import { describe, expect, it } from "vitest";
import { PORT_RESULT_MAX_BYTES } from "@shared/defaults";
import {
  buildChunkedPortMessages,
  ChunkedPortReceiver,
  PortTransferError,
  PUBLIC_FRAME_MAX_BYTES,
  StreamFrameParser,
  StreamProtocolError,
  validateTranslatedPng,
} from "@shared/protocol";

function makeFrame(status: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = status;
  new DataView(out.buffer).setUint32(1, payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

export function makeMinimalPng(width = 16, height = 16): Uint8Array {
  const png = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54,
    0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f, 0x00,
    0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ]);
  const view = new DataView(png.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return png;
}

describe("Strict backend stream protocol and Port chunking", () => {
  it("parses byte-split and coalesced frames cleanly", () => {
    const png = makeMinimalPng();
    const combined = new Uint8Array([
      ...makeFrame(3, new TextEncoder().encode("0")),
      ...makeFrame(4, new Uint8Array(0)),
      ...makeFrame(1, new TextEncoder().encode("translating")),
      ...makeFrame(0, png),
    ]);

    const parser = new StreamFrameParser();
    const statuses: number[] = [];
    // Feed 1 byte at a time to exercise header/body boundary splits
    for (let i = 0; i < combined.length; i += 1) {
      parser.push(combined.subarray(i, i + 1), (f) => statuses.push(f.status));
    }
    const terminal = parser.finish();
    expect(statuses).toEqual([3, 4, 1, 0]);
    expect(terminal.status).toBe(0);
    expect(terminal.payload).toEqual(png);
  });

  it("rejects unknown statuses, oversized frames, missing terminal frame, and trailing bytes", () => {
    const parserUnknown = new StreamFrameParser();
    expect(() => parserUnknown.push(makeFrame(9, new Uint8Array([1, 2])))).toThrow(
      StreamProtocolError
    );

    // Oversized status 1 (> 4 KB) rejected immediately from 5-byte header alone
    const headerOnly = new Uint8Array(5);
    headerOnly[0] = 1;
    new DataView(headerOnly.buffer).setUint32(1, PUBLIC_FRAME_MAX_BYTES[1] + 1, false);
    const parserOversized = new StreamFrameParser();
    expect(() => parserOversized.push(headerOnly)).toThrow(StreamProtocolError);

    // Premature EOF without terminal frame
    const parserEof = new StreamFrameParser();
    parserEof.push(makeFrame(1, new TextEncoder().encode("ocr")));
    expect(() => parserEof.finish()).toThrow(StreamProtocolError);

    // Trailing bytes after terminal status 2
    const parserTrailing = new StreamFrameParser();
    parserTrailing.push(makeFrame(2, new TextEncoder().encode("failed")));
    parserTrailing.push(new Uint8Array([0x01, 0x02]));
    expect(() => parserTrailing.finish()).toThrow(StreamProtocolError);

    // Duplicate terminal frame
    const parserDup = new StreamFrameParser();
    parserDup.push(makeFrame(2, new TextEncoder().encode("err")));
    expect(() => parserDup.push(makeFrame(0, makeMinimalPng()))).toThrow(StreamProtocolError);
  });

  it("validates translated PNG signatures, dimensions, and decode callback", async () => {
    const png = makeMinimalPng(32, 48);
    const dims = await validateTranslatedPng(png, async () => ({ width: 32, height: 48 }));
    expect(dims).toEqual({ width: 32, height: 48 });

    await expect(
      validateTranslatedPng(new TextEncoder().encode("not a png"))
    ).rejects.toThrow(StreamProtocolError);

    await expect(
      validateTranslatedPng(makeMinimalPng(20_000, 100))
    ).rejects.toThrow(StreamProtocolError);

    await expect(
      validateTranslatedPng(png, async () => {
        throw new Error("Corrupt IDAT");
      })
    ).rejects.toThrow(StreamProtocolError);
  });

  it("chunks valid Port transfers and enforces 25 MB Port limit and epoch isolation", () => {
    const payload = new Uint8Array(2500);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;

    const msgs = buildChunkedPortMessages({
      transferId: "t1",
      requestId: "r1",
      pageId: "p1",
      epoch: 2,
      jobId: "job-1",
      bytes: payload,
      fromCache: false,
      chunkSize: 1000,
    });
    expect(msgs.map((m) => m.type)).toEqual([
      "result_start",
      "result_chunk",
      "result_chunk",
      "result_chunk",
      "result_end",
    ]);

    let epoch = 2;
    const receiver = new ChunkedPortReceiver(() => epoch);
    let assembled: Uint8Array | null = null;
    for (const msg of msgs) {
      const res = receiver.handleMessage(msg);
      if (res) assembled = res.bytes;
    }
    expect(assembled).toEqual(payload);

    // Over 25 MB Port cap must fail explicitly without truncation
    const overCap = new Uint8Array(PORT_RESULT_MAX_BYTES + 1);
    expect(() =>
      buildChunkedPortMessages({
        transferId: "t2",
        requestId: "r2",
        pageId: "p1",
        epoch: 2,
        jobId: "job-2",
        bytes: overCap,
        fromCache: false,
      })
    ).toThrow(PortTransferError);

    // Stale epoch mid-transfer fails and releases buffers
    const staleReceiver = new ChunkedPortReceiver(() => epoch);
    staleReceiver.handleMessage(msgs[0]);
    epoch = 3;
    expect(() => staleReceiver.handleMessage(msgs[1])).toThrow(PortTransferError);
  });
});
