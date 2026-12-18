import {
  BACKEND_RESULT_MAX_BYTES,
  MAX_IMAGE_EDGE,
  MAX_IMAGE_PIXELS,
  PNG_MAGIC,
  PORT_CHUNK_BYTES,
  PORT_RESULT_MAX_BYTES,
} from "./defaults";
import type { PortServerMessage } from "./types";

export const PORT_NAME = "ocrmanga-translate";

/**
 * Exact public stream frame limits matching `PUBLIC_FRAME_MAX_BYTES` in
 * `manga-image-translator/server/sent_data_internal.py`.
 */
export const PUBLIC_FRAME_MAX_BYTES: Readonly<Record<number, number>> = {
  0: BACKEND_RESULT_MAX_BYTES, // 32 MB terminal result
  1: 4 * 1024, // 4 KB progress stage text
  2: 16 * 1024, // 16 KB terminal error text
  3: 64, // Queue position integer string
  4: 64, // Waiting / running marker
};

export type StreamFrameStatus = 0 | 1 | 2 | 3 | 4;

export interface ParsedStreamFrame {
  status: StreamFrameStatus;
  payload: Uint8Array;
}

export class StreamProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamProtocolError";
  }
}

export class PortTransferError extends Error {
  readonly code: "RESULT_OVER_CAP" | "INVALID_TRANSFER" | "TRUNCATED" | "STALE_EPOCH";

  constructor(
    code: "RESULT_OVER_CAP" | "INVALID_TRANSFER" | "TRUNCATED" | "STALE_EPOCH",
    message: string
  ) {
    super(message);
    this.name = "PortTransferError";
    this.code = code;
  }
}

/**
 * Incremental big-endian 5-byte-header stream parser:
 *   [1B uint8 status][4B uint32BE length][payload]
 * Rejects unknown statuses, oversized frames prior to payload allocation,
 * frames after a terminal frame, missing terminal frames, and trailing bytes.
 */
export class StreamFrameParser {
  private buffer = new Uint8Array(0);
  private offset = 0;
  private terminalStatus: 0 | 2 | null = null;
  private terminalPayload: Uint8Array | null = null;
  private finished = false;

  push(chunk: Uint8Array, onFrame?: (frame: ParsedStreamFrame) => void): void {
    if (this.finished) {
      throw new StreamProtocolError("Cannot push bytes after stream finished");
    }
    if (chunk.byteLength === 0) {
      return;
    }

    const unread = this.buffer.byteLength - this.offset;
    const next = new Uint8Array(unread + chunk.byteLength);
    if (unread > 0) {
      next.set(this.buffer.subarray(this.offset), 0);
    }
    next.set(chunk, unread);
    this.buffer = next;
    this.offset = 0;

    while (this.buffer.byteLength - this.offset >= 5) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + this.offset,
        5
      );
      const status = view.getUint8(0);
      const expectedLength = view.getUint32(1, false);

      if (!(status in PUBLIC_FRAME_MAX_BYTES)) {
        throw new StreamProtocolError(`Unknown stream frame status code: ${status}`);
      }

      const cap = PUBLIC_FRAME_MAX_BYTES[status];
      if (expectedLength > cap) {
        throw new StreamProtocolError(
          `Stream frame status ${status} length ${expectedLength} exceeds cap ${cap}`
        );
      }

      if (this.terminalStatus !== null) {
        throw new StreamProtocolError("Unexpected frame received after terminal frame");
      }

      const available = this.buffer.byteLength - this.offset;
      if (available < 5 + expectedLength) {
        break;
      }

      const payloadStart = this.offset + 5;
      const payload = this.buffer.slice(payloadStart, payloadStart + expectedLength);
      this.offset = payloadStart + expectedLength;

      const typedStatus = status as StreamFrameStatus;
      if (typedStatus === 0 || typedStatus === 2) {
        this.terminalStatus = typedStatus;
        this.terminalPayload = payload;
      }

      onFrame?.({ status: typedStatus, payload });
    }

    if (this.offset === this.buffer.byteLength) {
      this.buffer = new Uint8Array(0);
      this.offset = 0;
    } else if (this.offset > 64 * 1024) {
      this.buffer = this.buffer.slice(this.offset);
      this.offset = 0;
    }
  }

  finish(): { status: 0 | 2; payload: Uint8Array } {
    this.finished = true;
    const trailing = this.buffer.byteLength - this.offset;
    this.buffer = new Uint8Array(0);
    this.offset = 0;

    if (this.terminalStatus === null || this.terminalPayload === null) {
      throw new StreamProtocolError("Stream ended without a terminal frame (status 0 or 2)");
    }
    if (trailing > 0) {
      throw new StreamProtocolError(`Stream ended with ${trailing} trailing truncated bytes`);
    }
    return {
      status: this.terminalStatus,
      payload: this.terminalPayload,
    };
  }
}

export function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.byteLength) {
    return false;
  }
  for (let i = 0; i < PNG_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) {
      return false;
    }
  }
  return true;
}

export function parsePngDimensions(
  bytes: Uint8Array
): { width: number; height: number } | null {
  if (!hasPngMagic(bytes) || bytes.byteLength < 24) {
    return null;
  }
  // PNG IHDR chunk starts at byte 8: [4B length=13][4B "IHDR"][4B width][4B height]
  if (
    bytes[12] !== 0x49 || // I
    bytes[13] !== 0x48 || // H
    bytes[14] !== 0x44 || // D
    bytes[15] !== 0x52    // R
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) {
    return null;
  }
  return { width, height };
}

export interface ImageDecodeValidator {
  (bytes: Uint8Array): Promise<{ width: number; height: number }>;
}

export async function defaultBrowserBitmapValidator(
  bytes: Uint8Array
): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap !== "function") {
    const dims = parsePngDimensions(bytes);
    if (!dims) {
      throw new StreamProtocolError("PNG header validation failed");
    }
    return dims;
  }
  const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
  const bitmap = await createImageBitmap(blob);
  try {
    return { width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

export async function validateTranslatedPng(
  bytes: Uint8Array,
  decodeValidator: ImageDecodeValidator = defaultBrowserBitmapValidator
): Promise<{ width: number; height: number }> {
  if (bytes.byteLength === 0) {
    throw new StreamProtocolError("Translated PNG payload is empty");
  }
  if (bytes.byteLength > BACKEND_RESULT_MAX_BYTES) {
    throw new StreamProtocolError(
      `Translated PNG (${bytes.byteLength} bytes) exceeds backend cap (${BACKEND_RESULT_MAX_BYTES})`
    );
  }
  const headerDims = parsePngDimensions(bytes);
  if (!headerDims) {
    throw new StreamProtocolError("Translated output failed PNG signature/IHDR validation");
  }
  if (
    headerDims.width > MAX_IMAGE_EDGE ||
    headerDims.height > MAX_IMAGE_EDGE ||
    headerDims.width * headerDims.height > MAX_IMAGE_PIXELS
  ) {
    throw new StreamProtocolError(
      `Translated PNG dimensions ${headerDims.width}x${headerDims.height} exceed safety limits`
    );
  }

  let decoded: { width: number; height: number };
  try {
    decoded = await decodeValidator(bytes);
  } catch (err) {
    throw new StreamProtocolError(
      `Translated PNG failed image decode verification: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.width > MAX_IMAGE_EDGE ||
    decoded.height > MAX_IMAGE_EDGE ||
    decoded.width * decoded.height > MAX_IMAGE_PIXELS
  ) {
    throw new StreamProtocolError(
      `Decoded PNG dimensions ${decoded.width}x${decoded.height} exceed safety limits`
    );
  }
  return decoded;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface PortTransferParams {
  transferId: string;
  requestId: string;
  pageId: string;
  epoch: number;
  jobId: string | null;
  bytes: Uint8Array;
  fromCache: boolean;
  chunkSize?: number;
}

export function buildChunkedPortMessages(params: PortTransferParams): PortServerMessage[] {
  const chunkSize = params.chunkSize ?? PORT_CHUNK_BYTES;
  const totalBytes = params.bytes.byteLength;
  if (totalBytes === 0) {
    throw new PortTransferError("INVALID_TRANSFER", "Cannot transfer empty result payload");
  }
  if (totalBytes > PORT_RESULT_MAX_BYTES) {
    throw new PortTransferError(
      "RESULT_OVER_CAP",
      `Translated result (${totalBytes} bytes) exceeds 25 MB Port transfer cap (${PORT_RESULT_MAX_BYTES} bytes)`
    );
  }
  if (chunkSize <= 0 || chunkSize > PORT_CHUNK_BYTES) {
    throw new PortTransferError("INVALID_TRANSFER", `Invalid Port chunk size: ${chunkSize}`);
  }

  const totalChunks = Math.ceil(totalBytes / chunkSize);
  const messages: PortServerMessage[] = [
    {
      type: "result_start",
      transferId: params.transferId,
      requestId: params.requestId,
      pageId: params.pageId,
      epoch: params.epoch,
      jobId: params.jobId,
      mimeType: "image/png",
      totalBytes,
      totalChunks,
      fromCache: params.fromCache,
    },
  ];

  for (let idx = 0; idx < totalChunks; idx += 1) {
    const start = idx * chunkSize;
    const end = Math.min(start + chunkSize, totalBytes);
    const slice = params.bytes.subarray(start, end);
    messages.push({
      type: "result_chunk",
      transferId: params.transferId,
      requestId: params.requestId,
      pageId: params.pageId,
      epoch: params.epoch,
      chunkIndex: idx,
      chunkBytes: slice.byteLength,
      dataBase64: uint8ToBase64(slice),
    });
  }

  messages.push({
    type: "result_end",
    transferId: params.transferId,
    requestId: params.requestId,
    pageId: params.pageId,
    epoch: params.epoch,
    totalBytes,
    totalChunks,
  });

  return messages;
}

interface ActiveInboundTransfer {
  transferId: string;
  requestId: string;
  pageId: string;
  epoch: number;
  jobId: string | null;
  totalBytes: number;
  totalChunks: number;
  fromCache: boolean;
  nextChunkIndex: number;
  receivedBytes: number;
  buffer: Uint8Array;
}

/**
 * Reassembles chunked Port messages with strict bounds, ordering, epoch,
 * and byte-count verification, releasing buffers immediately on error/abort.
 */
export class ChunkedPortReceiver {
  private transfers = new Map<string, ActiveInboundTransfer>();

  constructor(private readonly getCurrentEpoch: () => number) {}

  handleMessage(
    msg: PortServerMessage
  ):
    | {
        transferId: string;
        requestId: string;
        pageId: string;
        epoch: number;
        jobId: string | null;
        bytes: Uint8Array;
        fromCache: boolean;
      }
    | null {
    if (msg.type === "result_start") {
      if (msg.epoch !== this.getCurrentEpoch()) {
        throw new PortTransferError("STALE_EPOCH", "Ignoring stale epoch transfer start");
      }
      if (
        msg.totalBytes <= 0 ||
        msg.totalBytes > PORT_RESULT_MAX_BYTES ||
        msg.totalChunks <= 0 ||
        this.transfers.has(msg.transferId)
      ) {
        throw new PortTransferError("INVALID_TRANSFER", "Invalid or duplicate transfer start");
      }
      this.transfers.set(msg.transferId, {
        transferId: msg.transferId,
        requestId: msg.requestId,
        pageId: msg.pageId,
        epoch: msg.epoch,
        jobId: msg.jobId,
        totalBytes: msg.totalBytes,
        totalChunks: msg.totalChunks,
        fromCache: msg.fromCache,
        nextChunkIndex: 0,
        receivedBytes: 0,
        buffer: new Uint8Array(msg.totalBytes),
      });
      return null;
    }

    if (msg.type === "result_chunk") {
      const active = this.transfers.get(msg.transferId);
      if (!active) {
        throw new PortTransferError("INVALID_TRANSFER", "Received chunk for unknown transfer");
      }
      if (
        msg.epoch !== this.getCurrentEpoch() ||
        msg.epoch !== active.epoch ||
        msg.requestId !== active.requestId ||
        msg.pageId !== active.pageId
      ) {
        this.transfers.delete(msg.transferId);
        throw new PortTransferError("STALE_EPOCH", "Transfer chunk epoch/identity mismatch");
      }
      if (msg.chunkIndex !== active.nextChunkIndex || msg.chunkIndex >= active.totalChunks) {
        this.transfers.delete(msg.transferId);
        throw new PortTransferError("INVALID_TRANSFER", "Out-of-order or duplicate chunk index");
      }

      let decoded: Uint8Array;
      try {
        decoded = base64ToUint8(msg.dataBase64);
      } catch {
        this.transfers.delete(msg.transferId);
        throw new PortTransferError("INVALID_TRANSFER", "Corrupt base64 chunk payload");
      }

      if (decoded.byteLength === 0 || decoded.byteLength !== msg.chunkBytes) {
        this.transfers.delete(msg.transferId);
        throw new PortTransferError("INVALID_TRANSFER", "Chunk byte length mismatch");
      }
      if (active.receivedBytes + decoded.byteLength > active.totalBytes) {
        this.transfers.delete(msg.transferId);
        throw new PortTransferError("RESULT_OVER_CAP", "Accumulated chunk bytes exceed announced total");
      }

      active.buffer.set(decoded, active.receivedBytes);
      active.receivedBytes += decoded.byteLength;
      active.nextChunkIndex += 1;
      return null;
    }

    if (msg.type === "result_end") {
      const active = this.transfers.get(msg.transferId);
      this.transfers.delete(msg.transferId);
      if (!active) {
        throw new PortTransferError("INVALID_TRANSFER", "Received result_end for unknown transfer");
      }
      if (
        msg.epoch !== this.getCurrentEpoch() ||
        msg.epoch !== active.epoch ||
        msg.requestId !== active.requestId ||
        msg.pageId !== active.pageId
      ) {
        throw new PortTransferError("STALE_EPOCH", "Transfer end epoch/identity mismatch");
      }
      if (
        active.nextChunkIndex !== active.totalChunks ||
        active.receivedBytes !== active.totalBytes ||
        msg.totalBytes !== active.totalBytes ||
        msg.totalChunks !== active.totalChunks
      ) {
        throw new PortTransferError("TRUNCATED", "Transfer ended with missing chunks or bytes");
      }
      return {
        transferId: active.transferId,
        requestId: active.requestId,
        pageId: active.pageId,
        epoch: active.epoch,
        jobId: active.jobId,
        bytes: active.buffer,
        fromCache: active.fromCache,
      };
    }

    return null;
  }

  abortRequest(requestId: string): void {
    for (const [id, active] of this.transfers.entries()) {
      if (active.requestId === requestId) {
        this.transfers.delete(id);
      }
    }
  }

  abortAll(): void {
    this.transfers.clear();
  }
}
