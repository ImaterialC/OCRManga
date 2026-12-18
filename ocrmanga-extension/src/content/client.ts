import {
  ChunkedPortReceiver,
  PORT_NAME,
  PortTransferError,
} from "@shared/protocol";
import type {
  LedgerJobState,
  PortClientMessage,
  PortServerMessage,
  StructuredError,
} from "@shared/types";

export interface ContentJobCallbacks {
  onAccepted?: (info: { idempotencyKey: string; jobId: string | null; cached: boolean }) => void;
  onStatus?: (info: {
    jobId: string | null;
    state: LedgerJobState;
    progressStage?: string | null;
    queuePosition?: number | null;
  }) => void;
  onCompleted?: (result: {
    bytes: Uint8Array;
    jobId: string | null;
    fromCache: boolean;
  }) => void;
  onError?: (error: StructuredError) => void;
}

interface PendingPageRequest {
  requestId: string;
  pageId: string;
  epoch: number;
  callbacks: ContentJobCallbacks;
}

/**
 * Content-script Port client handling M2 bounded chunked transfers, chapter epoch
 * isolation, and automatic SW-restart reconnect reconciliation.
 * Never handles or stores API tokens.
 */
export class ContentPortClient {
  private port: chrome.runtime.Port | null = null;
  private currentEpoch = 0;
  private readonly pending = new Map<string, PendingPageRequest>();
  private readonly receiver: ChunkedPortReceiver;
  private reconnectDelayMs = 250;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly connectFn: (info: { name: string }) => chrome.runtime.Port = (info) =>
      chrome.runtime.connect(info)
  ) {
    this.receiver = new ChunkedPortReceiver(() => this.currentEpoch);
  }

  getEpoch(): number {
    return this.currentEpoch;
  }

  advanceEpoch(): number {
    this.currentEpoch += 1;
    this.receiver.abortAll();
    for (const [reqId, req] of this.pending.entries()) {
      if (req.epoch !== this.currentEpoch) {
        this.pending.delete(reqId);
      }
    }
    return this.currentEpoch;
  }

  connect(): chrome.runtime.Port {
    if (this.port) {
      return this.port;
    }
    const port = this.connectFn({ name: PORT_NAME });
    this.port = port;

    port.onMessage.addListener((rawMsg: unknown) => {
      if (this.port !== port || this.disposed) return;
      this.reconnectDelayMs = 250;
      this.handleServerMessage(rawMsg as PortServerMessage);
    });

    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = null;
      this.receiver.abortAll();
      if (!this.disposed && this.pending.size > 0) {
        this.scheduleReconnect();
      }
    });

    return port;
  }

  requestTranslation(params: {
    pageId: string;
    sourceUrl?: string;
    imageBase64?: string;
    callbacks: ContentJobCallbacks;
  }): string {
    // crypto.randomUUID is unavailable on ordinary HTTP reader pages.
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, "0")).join("");
    const epoch = this.currentEpoch;
    this.pending.set(requestId, {
      requestId,
      pageId: params.pageId,
      epoch,
      callbacks: params.callbacks,
    });

    const msg: PortClientMessage = {
      type: "translate_request",
      requestId,
      pageId: params.pageId,
      epoch,
      sourceUrl: params.sourceUrl,
      imageBase64: params.imageBase64,
    };
    try {
      this.connect().postMessage(msg);
    } catch (error) {
      this.pending.delete(requestId);
      throw error;
    }
    return requestId;
  }

  cancelTranslation(requestId: string): void {
    const req = this.pending.get(requestId);
    if (!req) return;
    this.receiver.abortRequest(requestId);
    this.pending.delete(requestId);
    try {
      this.connect().postMessage({
        type: "cancel_request",
        requestId: req.requestId,
        pageId: req.pageId,
        epoch: req.epoch,
      } satisfies PortClientMessage);
    } catch {
      // Local cancellation is final even if the worker has gone away.
    }
    req.callbacks.onError?.({
      category: "CANCELLED", message: "Translation request cancelled", retryable: false,
    });
  }

  reconcilePending(): void {
    if (this.pending.size === 0) return;
    const byPage = new Map<string, string[]>();
    for (const req of this.pending.values()) {
      if (req.epoch !== this.currentEpoch) continue;
      const list = byPage.get(req.pageId) ?? [];
      list.push(req.requestId);
      byPage.set(req.pageId, list);
    }

    const port = this.connect();
    for (const [pageId, requestIds] of byPage.entries()) {
      for (let offset = 0; offset < requestIds.length; offset += 256) {
        port.postMessage({
          type: "reconcile_page", pageId, epoch: this.currentEpoch,
          requestIds: requestIds.slice(offset, offset + 256),
        } satisfies PortClientMessage);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.receiver.abortAll();
    this.pending.clear();
    if (this.port) {
      try {
        this.port.disconnect();
      } catch {
        // Ignore disconnect error
      }
      this.port = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 4_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.pending.size === 0) return;
      try {
        this.reconcilePending();
      } catch {
        this.scheduleReconnect();
      }
    }, delay);
  }

  private handleServerMessage(msg: PortServerMessage): void {
    if (!msg || typeof msg.type !== "string") return;
    // validatePortSender may fail before the worker has seen any request IDs.
    // Finish every pending request before disconnect instead of reconnecting forever.
    if (msg.type === "job_error" && msg.epoch === -1 && !msg.requestId &&
        !msg.pageId && msg.error?.category === "PERMISSION") {
      this.receiver.abortAll();
      const requests = Array.from(this.pending.values());
      this.pending.clear();
      for (const request of requests) request.callbacks.onError?.(msg.error);
      return;
    }
    if (msg.epoch !== this.currentEpoch) {
      // Ignore stale epoch deliveries without applying to current page
      if (msg.requestId) {
        this.receiver.abortRequest(msg.requestId);
      }
      return;
    }

    const req = this.pending.get(msg.requestId);
    if (!req || req.epoch !== msg.epoch || req.pageId !== msg.pageId) {
      return;
    }

    if (msg.type === "job_accepted") {
      req.callbacks.onAccepted?.({
        idempotencyKey: msg.idempotencyKey,
        jobId: msg.jobId,
        cached: msg.cached,
      });
      return;
    }

    if (msg.type === "job_status") {
      req.callbacks.onStatus?.({
        jobId: msg.jobId,
        state: msg.state,
        progressStage: msg.progressStage,
        queuePosition: msg.queuePosition,
      });
      return;
    }

    if (msg.type === "job_error") {
      this.receiver.abortRequest(req.requestId);
      this.pending.delete(req.requestId);
      req.callbacks.onError?.(msg.error);
      return;
    }

    if (
      msg.type === "result_start" ||
      msg.type === "result_chunk" ||
      msg.type === "result_end"
    ) {
      try {
        const completed = this.receiver.handleMessage(msg);
        if (completed) {
          this.pending.delete(req.requestId);
          req.callbacks.onCompleted?.({
            bytes: completed.bytes,
            jobId: completed.jobId,
            fromCache: completed.fromCache,
          });
        }
      } catch (err) {
        this.receiver.abortRequest(req.requestId);
        this.pending.delete(req.requestId);
        req.callbacks.onError?.({
          category:
            err instanceof PortTransferError && err.code === "RESULT_OVER_CAP"
              ? "RESULT_OVER_CAP"
              : "MALFORMED_STREAM",
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
        });
      }
    }
  }
}
