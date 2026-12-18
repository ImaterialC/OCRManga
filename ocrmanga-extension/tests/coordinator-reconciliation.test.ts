import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendApiClient } from "@background/api-client";
import { ResultCacheDB } from "@background/cache-db";
import { JobCoordinator } from "@background/job-coordinator";
import { ContentPortClient } from "../src/content/client";
import {
  CANONICAL_OFFLINE_SUGOI_CONFIG,
  createDefaultSettings,
  PORT_RESULT_MAX_BYTES,
} from "@shared/defaults";
import { computeIdempotencyKey } from "@shared/hash";
import { PORT_NAME } from "@shared/protocol";
import type { PortClientMessage, PortServerMessage } from "@shared/types";
import { makeMinimalPng } from "./fixture";

function makeFrame(status: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = status;
  new DataView(out.buffer).setUint32(1, payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

function createInMemoryChromeStorage() {
  const localStore: Record<string, unknown> = {};
  const sessionStore: Record<string, unknown> = {};
  return {
    localStore,
    sessionStore,
    chromeMock: {
      runtime: { id: "a".repeat(32) },
      storage: {
        local: {
          setAccessLevel: vi.fn(async () => undefined),
          get: vi.fn(async (k: string) => ({ [k]: localStore[k] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(localStore, obj);
          }),
          remove: vi.fn(async (k: string) => {
            delete localStore[k];
          }),
        },
        session: {
          setAccessLevel: vi.fn(async () => undefined),
          get: vi.fn(async (k: string) => ({ [k]: sessionStore[k] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(sessionStore, obj);
          }),
        },
      },
    },
  };
}

function createPortPair(
  coordinator: JobCoordinator,
  tabId: number,
  pageOrigin = "https://reader.example.com"
) {
  const portId = `port-${tabId}-${Math.random().toString(36).slice(2)}`;
  const clientListeners: Array<(msg: PortServerMessage) => void> = [];
  const disconnectListeners: Array<() => void> = [];

  const serverEndpoint = {
    postMessage(msg: PortServerMessage) {
      for (const fn of clientListeners) fn(msg);
    },
  };

  coordinator.registerPort(portId, serverEndpoint, {
    tabId,
    frameId: 0,
    origin: pageOrigin,
  });

  const clientPort = {
    name: PORT_NAME,
    postMessage(msg: PortClientMessage) {
      void coordinator.handlePortMessage(portId, msg);
    },
    disconnect() {
      void coordinator.handlePortDisconnect(portId);
      for (const fn of disconnectListeners) fn();
    },
    onMessage: {
      addListener(fn: (msg: PortServerMessage) => void) {
        clientListeners.push(fn);
      },
    },
    onDisconnect: {
      addListener(fn: () => void) {
        disconnectListeners.push(fn);
      },
    },
  } as unknown as chrome.runtime.Port;

  return { portId, clientPort, triggerDisconnect: () => {
    void coordinator.handlePortDisconnect(portId);
    for (const fn of disconnectListeners) fn();
  }};
}

describe("JobCoordinator reconciliation, dedup, cancellation isolation, and limits", () => {
  const origChrome = globalThis.chrome;
  const origWindow = globalThis.window;

  beforeEach(() => {
    vi.spyOn(BackendApiClient.prototype, "getHealthDetails").mockResolvedValue({
      model_fingerprint: "fp-m1",
      sugoi: { provider: "local", verified: true, cache_identity_verified: true },
    } as Awaited<ReturnType<BackendApiClient["getHealthDetails"]>>);
    const { chromeMock } = createInMemoryChromeStorage();
    // @ts-expect-error test harness override
    globalThis.window = undefined;
    globalThis.chrome = chromeMock as unknown as typeof chrome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.chrome = origChrome;
    globalThis.window = origWindow;
  });

  it("reconciles SW restart mid-job via GET /jobs/{id} without duplicate inference (G1)", async () => {
    const inputPng = makeMinimalPng(16, 16);
    const outputPng = makeMinimalPng(16, 16);
    let postSubmitCount = 0;
    let streamAttachCount = 0;
    let resultFetchCount = 0;

    // Fetch mock: first submission returns headers + progress, then drops stream abruptly
    const fetchSw1 = vi.fn(async (url: string) => {
      if (url.endsWith("/translate/with-form/image/stream")) {
        postSubmitCount += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(makeFrame(1, new TextEncoder().encode("detection")));
            // Terminate without terminal frame to simulate SW/stream interruption
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "X-Job-Id": "job-sw-restart-1", "X-Subscriber-Id": "sub-1" },
        });
      }
      if (url.endsWith("/jobs/job-sw-restart-1")) {
        return new Response(
          JSON.stringify({
            job_id: "job-sw-restart-1",
            idempotency_key: null,
            endpoint_kind: "image",
            status: "running",
            progress_stage: "translating",
            queue_position: null,
            error_code: null,
            error_message: null,
            result_available: false,
            result_size_bytes: 0,
            subscriber_count: 0,
            cancel_requested: false,
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/jobs/job-sw-restart-1/stream")) {
        streamAttachCount += 1;
        return new Response(makeFrame(0, outputPng).slice().buffer, {
          status: 200,
          headers: { "X-Job-Id": "job-sw-restart-1", "X-Subscriber-Id": "sub-2" },
        });
      }
      if (url.endsWith("/jobs/job-sw-restart-1/result")) {
        resultFetchCount += 1;
        return new Response(outputPng.slice().buffer, { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const settings = {
      ...createDefaultSettings(),
      lastModelFingerprint: "fp-m1",
    };

    const cacheDb = new ResultCacheDB({
      idbFactory: new IDBFactory(),
      decodeValidator: async () => ({ width: 16, height: 16 }),
    });

    // Worker 1 starts the request, then simulates death before completion
    const coord1 = new JobCoordinator({
      workerInstanceId: "sw-instance-1",
      fetchFn: fetchSw1,
      cacheDb,
      decodeValidator: async () => ({ width: 16, height: 16 }),
      loadTokenFn: async () => "tok-123",
      loadSettingsFn: async () => settings,
    });

    // Seed session ledger as if sw-instance-1 was interrupted mid-stream
    const key = await computeIdempotencyKey(inputPng, CANONICAL_OFFLINE_SUGOI_CONFIG, "fp-m1", "image");
    const pair1 = createPortPair(coord1, 1);
    const client = new ContentPortClient(() => pair1.clientPort);

    const completedPromise = new Promise<Uint8Array>((resolve, reject) => {
      client.requestTranslation({
        pageId: "page-1",
        imageBase64: btoa(String.fromCharCode(...inputPng)),
        callbacks: {
          onCompleted: (res) => resolve(res.bytes),
          onError: (err) => reject(new Error(`${err.category}: ${err.message}`)),
        },
      });
    });

    // Wait briefly for sw-instance-1 to record X-Job-Id and hit premature stream EOF
    await new Promise((r) => setTimeout(r, 30));

    // Note: coord1 reconciled via getJobStatus -> attachJobStream on retryable EOF!
    const received = await completedPromise;
    expect(received).toEqual(outputPng);
    expect(postSubmitCount).toBe(1);
    expect(streamAttachCount).toBe(1);
    expect(resultFetchCount).toBe(0);

    // Also test cold SW restart reconciliation when an entry from sw-old is left in ledger
    const coord2 = new JobCoordinator({
      workerInstanceId: "sw-instance-2",
      fetchFn: vi.fn(async (url: string) => {
        if (url.endsWith("/jobs/job-cold-2")) {
          return new Response(
            JSON.stringify({
              job_id: "job-cold-2",
              idempotency_key: key,
              endpoint_kind: "image",
              status: "completed",
              progress_stage: null,
              queue_position: null,
              error_code: null,
              error_message: null,
              result_available: true,
              result_size_bytes: outputPng.byteLength,
              subscriber_count: 0,
              cancel_requested: false,
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/jobs/job-cold-2/result")) {
          return new Response(outputPng.slice().buffer, { status: 200 });
        }
        throw new Error(`Unexpected POST/URL during cold reconcile: ${url}`);
      }) as unknown as typeof fetch,
      cacheDb: new ResultCacheDB({
        idbFactory: new IDBFactory(),
        decodeValidator: async () => ({ width: 16, height: 16 }),
      }),
      decodeValidator: async () => ({ width: 16, height: 16 }),
      loadTokenFn: async () => "tok-123",
      loadSettingsFn: async () => settings,
    });

    await chrome.storage.session.set({
      ocrmanga_job_ledger: {
        [key]: {
          idempotencyKey: key,
          jobId: "job-cold-2",
          subscriberId: "old-sub",
          workerInstanceId: "sw-dead-old",
          state: "running",
          endpointKind: "image",
          modelFingerprint: "fp-m1",
          configHash: "ch",
          subscribers: [],
          createdAt: Date.now() - 5000,
          updatedAt: Date.now() - 5000,
        },
      },
    });

    await coord2.reconcilePendingJobs();
    const afterReconcile = (await chrome.storage.session.get("ocrmanga_job_ledger"))
      .ocrmanga_job_ledger as Record<string, { state: string }>;
    expect(afterReconcile[key].state).toBe("completed");
    cacheDb.close();
  });

  it("preserves subscriber cancellation isolation and deduplicates shared jobs", async () => {
    const inputPng = makeMinimalPng(12, 12);
    const outputPng = makeMinimalPng(12, 12);
    let postCount = 0;
    let cancelCalled = false;
    let releaseBackendStream!: () => void;

    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("/translate/with-form/image/stream")) {
        postCount += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(makeFrame(1, new TextEncoder().encode("ocr")));
            releaseBackendStream = () => {
              controller.enqueue(makeFrame(0, outputPng));
              controller.close();
            };
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "X-Job-Id": "shared-job-1", "X-Subscriber-Id": "sub-shared" },
        });
      }
      if (url.includes("/cancel")) {
        cancelCalled = true;
        return new Response(JSON.stringify({ action: "cancelled" }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const coord = new JobCoordinator({
      fetchFn,
      cacheDb: new ResultCacheDB({
        idbFactory: new IDBFactory(),
        decodeValidator: async () => ({ width: 12, height: 12 }),
      }),
      decodeValidator: async () => ({ width: 12, height: 12 }),
      loadTokenFn: async () => "tok-123",
      loadSettingsFn: async () => ({
        ...createDefaultSettings(),
        lastModelFingerprint: "fp-m1",
      }),
    });

    const p1 = createPortPair(coord, 1);
    const p2 = createPortPair(coord, 2);
    const c1 = new ContentPortClient(() => p1.clientPort);
    const c2 = new ContentPortClient(() => p2.clientPort);

    const b64 = btoa(String.fromCharCode(...inputPng));
    const tab1Events: string[] = [];
    let req1 = "";
    let accepted = 0;
    const tab2Result = new Promise<Uint8Array>((resolve, reject) => {
      req1 = c1.requestTranslation({
        pageId: "p1",
        imageBase64: b64,
        callbacks: {
          onAccepted: () => { accepted++; },
          onCompleted: () => tab1Events.push("completed"),
          onError: (e) => tab1Events.push(`error:${e.category}`),
        },
      });
      c2.requestTranslation({
        pageId: "p1",
        imageBase64: b64,
        callbacks: {
          onAccepted: () => { accepted++; },
          onCompleted: (res) => resolve(res.bytes),
          onError: (e) => reject(new Error(e.message)),
        },
      });

    });

    await vi.waitFor(() => {
      expect(accepted).toBe(2);
      expect(releaseBackendStream).toBeTypeOf("function");
    });
    c1.cancelTranslation(req1);
    expect(postCount).toBe(1);
    expect(cancelCalled).toBe(false);

    releaseBackendStream();
    const tab2Bytes = await tab2Result;
    expect(tab2Bytes).toEqual(outputPng);
    expect(tab1Events).toEqual(["error:CANCELLED"]);
    expect(tab1Events).not.toContain("completed");
  });

  it("never retries HTTP 409 and rejects >25 MB results cleanly without truncation", async () => {
    const inputPng = makeMinimalPng(8, 8);
    const b64 = btoa(String.fromCharCode(...inputPng));
    let conflictCalls = 0;

    const coordConflict = new JobCoordinator({
      fetchFn: vi.fn(async () => {
        conflictCalls += 1;
        return new Response(JSON.stringify({ detail: "Idempotency mismatch" }), {
          status: 409,
        });
      }) as unknown as typeof fetch,
      cacheDb: new ResultCacheDB({
        idbFactory: new IDBFactory(),
        decodeValidator: async () => ({ width: 8, height: 8 }),
      }),
      decodeValidator: async () => ({ width: 8, height: 8 }),
      loadTokenFn: async () => "tok-123",
      loadSettingsFn: async () => ({
        ...createDefaultSettings(),
        lastModelFingerprint: "fp-m1",
      }),
    });

    const pConflict = createPortPair(coordConflict, 10);
    const cConflict = new ContentPortClient(() => pConflict.clientPort);
    const err409 = await new Promise<{ category: string }>((resolve) => {
      cConflict.requestTranslation({
        pageId: "p1",
        imageBase64: b64,
        callbacks: { onError: (e) => resolve(e) },
      });
    });
    expect(err409.category).toBe("CONFLICT");
    expect(conflictCalls).toBe(1);

    // >25 MB result (within 32 MB backend cap, over 25 MB Port cap) -> RESULT_OVER_CAP
    const oversizedPng = new Uint8Array(PORT_RESULT_MAX_BYTES + 128);
    oversizedPng.set(makeMinimalPng(64, 64), 0);
    const coordCap = new JobCoordinator({
      fetchFn: vi.fn(async () =>
        new Response(makeFrame(0, oversizedPng).slice().buffer, {
          status: 200,
          headers: { "X-Job-Id": "job-over-25mb" },
        })
      ) as unknown as typeof fetch,
      cacheDb: new ResultCacheDB({
        idbFactory: new IDBFactory(),
        decodeValidator: async () => ({ width: 64, height: 64 }),
      }),
      decodeValidator: async () => ({ width: 64, height: 64 }),
      loadTokenFn: async () => "tok-123",
      loadSettingsFn: async () => ({
        ...createDefaultSettings(),
        lastModelFingerprint: "fp-m1",
      }),
    });

    const pCap = createPortPair(coordCap, 11);
    const cCap = new ContentPortClient(() => pCap.clientPort);
    const errCap = await new Promise<{ category: string }>((resolve) => {
      cCap.requestTranslation({
        pageId: "p1",
        imageBase64: b64,
        callbacks: { onError: (e) => resolve(e) },
      });
    });
    expect(errCap.category).toBe("RESULT_OVER_CAP");
  });
});
