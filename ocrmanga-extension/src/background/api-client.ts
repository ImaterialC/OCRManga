import {
  BACKEND_RESULT_MAX_BYTES,
  canonicalJsonStringify,
  normalizeAndValidateBackendUrl,
} from "@shared/defaults";
import { readResponseBytesBounded } from "./image-fetcher";
import { isValidIdempotencyKey } from "@shared/hash";
import {
  type ImageDecodeValidator,
  StreamFrameParser,
  StreamProtocolError,
  validateTranslatedPng,
} from "@shared/protocol";
import type {
  BackendHealth,
  BackendHealthDetails,
  CancelJobResponse,
  JobStatusResponse,
  OCRMangaConfig,
  PairResponse,
  StructuredError,
  SugoiConfigUpdatePayload,
  SugoiServiceStatus,
  SugoiStartResponse,
  SugoiTestResponse,
} from "@shared/types";

export class BackendApiError extends Error {
  readonly structured: StructuredError;

  constructor(structured: StructuredError) {
    super(structured.message);
    this.name = "BackendApiError";
    this.structured = structured;
  }
}

export interface StreamEventCallbacks {
  onHeaders?: (info: {
    jobId: string | null;
    subscriberId: string | null;
    idempotencyKey: string | null;
    modelFingerprint?: string | null;
  }) => void | Promise<void>;
  onQueuePosition?: (position: number) => void;
  onWaiting?: () => void;
  onProgress?: (stage: string) => void;
}

export interface ApiClientDeps {
  fetchFn?: typeof fetch;
  decodeValidator?: ImageDecodeValidator;
}

function mapHttpStatusToError(
  status: number,
  detail: string,
  jobId?: string
): StructuredError {
  if (status === 401) {
    return {
      category: "AUTHENTICATION",
      message: detail || "Authentication required or invalid API token",
      statusCode: 401,
      retryable: false,
      jobId,
    };
  }
  if (status === 403) {
    return {
      category: "PERMISSION",
      message: detail || "Extension origin not paired or host rejected",
      statusCode: 403,
      retryable: false,
      jobId,
    };
  }
  if (status === 409) {
    return {
      category: "CONFLICT",
      message: detail || "Idempotency key conflict with different payload/config",
      statusCode: 409,
      retryable: false,
      jobId,
    };
  }
  if (status === 410) {
    return {
      category: "RESULT_EXPIRED",
      message: detail || "Backend job result has expired",
      statusCode: 410,
      retryable: false,
      jobId,
    };
  }
  if (status === 404) {
    return {
      category: "INTERRUPTED",
      message: detail || "Job not found on backend",
      statusCode: 404,
      retryable: false,
      jobId,
    };
  }
  if (status === 400 || status === 413 || status === 422) {
    return {
      category: "INVALID_INPUT",
      message: detail || `Backend rejected input (HTTP ${status})`,
      statusCode: status,
      retryable: false,
      jobId,
    };
  }
  if (status === 429 || status === 503) {
    return {
      category: "CAPACITY",
      message: detail || `Backend busy or degraded (HTTP ${status})`,
      statusCode: status,
      retryable: true,
      jobId,
    };
  }
  return {
    category: "SERVER_FAILURE",
    message: detail || `Backend error (HTTP ${status})`,
    statusCode: status,
    retryable: status >= 500,
    jobId,
  };
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text) as { detail?: unknown };
      if (typeof parsed.detail === "string") {
        return parsed.detail;
      }
      if (parsed.detail && typeof parsed.detail === "object") {
        const obj = parsed.detail as { message?: unknown; code?: unknown };
        if (typeof obj.message === "string") {
          return typeof obj.code === "string" ? `[${obj.code}] ${obj.message}` : obj.message;
        }
      }
    } catch {
      // Non-JSON error body
    }
    return text.slice(0, 512);
  } catch {
    return `HTTP ${response.status}`;
  }
}

export class BackendApiClient {
  private readonly fetchFn: typeof fetch;
  private readonly decodeValidator?: ImageDecodeValidator;

  constructor(deps: ApiClientDeps = {}) {
    this.fetchFn = deps.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.decodeValidator = deps.decodeValidator;
  }

  private authHeaders(token: string): Record<string, string> {
    return {
      "X-OCRManga-Token": token,
    };
  }

  async checkHealth(backendUrl: string): Promise<BackendHealth> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    let res: Response;
    try {
      res = await this.fetchFn(`${base}/health`, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      throw new BackendApiError({
        category: "SERVER_FAILURE",
        message: `Backend unreachable at ${base}: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      });
    }
    if (res.status !== 200 && res.status !== 503) {
      const detail = await readErrorDetail(res);
      throw new BackendApiError(mapHttpStatusToError(res.status, detail));
    }
    const health = await res.json().catch(() => null);
    if (!["ok", "degraded"].includes(health?.status) || typeof health.auth_required !== "boolean") {
      throw new Error("Port 8000 did not return OCRManga health. Check the running server.");
    }
    return health as BackendHealth;
  }

  async getHealthDetails(backendUrl: string, token: string): Promise<BackendHealthDetails> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(`${base}/health/details`, {
      method: "GET",
      headers: this.authHeaders(token),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return (await res.json()) as BackendHealthDetails;
  }

  async getSugoiStatus(backendUrl: string, token: string): Promise<{ status: SugoiServiceStatus; model_fingerprint: string }> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(`${base}/sugoi/status`, {
      method: "GET",
      headers: this.authHeaders(token),
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    return (await res.json()) as { status: SugoiServiceStatus; model_fingerprint: string };
  }

  async saveSugoiConfig(
    backendUrl: string,
    token: string,
    payload: SugoiConfigUpdatePayload
  ): Promise<{ ok: boolean; status: SugoiServiceStatus; model_fingerprint: string }> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(`${base}/sugoi/config`, {
      method: "POST",
      headers: {
        ...this.authHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    return (await res.json()) as { ok: boolean; status: SugoiServiceStatus; model_fingerprint: string };
  }

  async testSugoiConnection(backendUrl: string, token: string): Promise<SugoiTestResponse> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(`${base}/sugoi/test`, {
      method: "POST",
      headers: this.authHeaders(token),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return (await res.json()) as SugoiTestResponse;
  }

  async startSugoiService(backendUrl: string, token: string): Promise<SugoiStartResponse> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(`${base}/sugoi/start`, {
      method: "POST",
      headers: this.authHeaders(token),
      cache: "no-store",
      signal: AbortSignal.timeout(35_000),
    });
    return (await res.json()) as SugoiStartResponse;
  }

  async pairExtension(backendUrl: string, token: string): Promise<PairResponse> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(`${base}/auth/pair`, {
      method: "POST",
      headers: this.authHeaders(token),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    return (await res.json()) as PairResponse;
  }

  async getJobStatus(
    backendUrl: string,
    token: string,
    jobId: string
  ): Promise<JobStatusResponse> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(
      `${base}/jobs/${encodeURIComponent(jobId)}`,
      {
        method: "GET",
        headers: this.authHeaders(token),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      },
      jobId
    );
    const status = (await res.json()) as JobStatusResponse;
    if (status?.job_id !== jobId) {
      throw new BackendApiError({category: "CONFLICT", message: "Unexpected job ID", retryable: false});
    }
    return status;
  }

  async getJobByKey(
    backendUrl: string,
    token: string,
    idempotencyKey: string
  ): Promise<JobStatusResponse> {
    if (!isValidIdempotencyKey(idempotencyKey)) {
      throw new BackendApiError({
        category: "INVALID_INPUT",
        message: "Invalid idempotency key format",
        retryable: false,
      });
    }
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(`${base}/jobs/by-key/${idempotencyKey}`, {
      method: "GET",
      headers: this.authHeaders(token),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    return (await res.json()) as JobStatusResponse;
  }

  async getJobResult(
    backendUrl: string,
    token: string,
    jobId: string,
    expectedModelFingerprint?: string
  ): Promise<Uint8Array> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(
      `${base}/jobs/${encodeURIComponent(jobId)}/result`,
      {
        method: "GET",
        headers: this.authHeaders(token),
        cache: "no-store",
        signal: AbortSignal.timeout(30_000),
      },
      jobId
    );
    const headerFp = res.headers.get("x-model-fingerprint");
    if (expectedModelFingerprint && headerFp && headerFp !== expectedModelFingerprint) {
      await res.body?.cancel().catch(() => undefined);
      throw new BackendApiError({
        category: "CONFLICT",
        message: "Backend job result model fingerprint mismatch",
        retryable: false,
        jobId,
      });
    }
    let bytes: Uint8Array;
    try {
      bytes = await readResponseBytesBounded(res, BACKEND_RESULT_MAX_BYTES);
      await validateTranslatedPng(bytes, this.decodeValidator);
    } catch (err) {
      throw new BackendApiError({
        category: "MALFORMED_STREAM",
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
        jobId,
      });
    }
    return bytes;
  }

  async cancelJob(
    backendUrl: string,
    token: string,
    jobId: string,
    opts?: { subscriberId?: string | null; force?: boolean }
  ): Promise<CancelJobResponse> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const headers = this.authHeaders(token);
    if (opts?.subscriberId) {
      headers["X-Subscriber-Id"] = opts.subscriberId;
    }
    const forceFlag = opts?.force ? "true" : "false";
    const res = await this.fetchWithError(
      `${base}/jobs/${encodeURIComponent(jobId)}/cancel?force=${forceFlag}`,
      {
        method: "POST",
        headers,
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      },
      jobId
    );
    return (await res.json()) as CancelJobResponse;
  }

  async submitTranslateStream(
    backendUrl: string,
    token: string,
    params: {
      imageBytes: Uint8Array;
      mimeType: string;
      config: OCRMangaConfig;
      idempotencyKey: string;
      modelFingerprint?: string;
    },
    callbacks: StreamEventCallbacks = {},
    signal?: AbortSignal
  ): Promise<{
    jobId: string | null;
    subscriberId: string | null;
    modelFingerprint?: string | null;
    pngBytes: Uint8Array;
  }> {
    if (!isValidIdempotencyKey(params.idempotencyKey)) {
      throw new BackendApiError({
        category: "INVALID_INPUT",
        message: "Idempotency key must be a 64-char SHA-256 hex digest",
        retryable: false,
      });
    }
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const form = new FormData();
    const ext = params.mimeType.split("/")[1] || "png";
    const blob = new Blob([new Uint8Array(params.imageBytes)], {
      type: params.mimeType,
    });
    form.append("image", blob, `page.${ext}`);
    form.append("config", canonicalJsonStringify(params.config));

    const headers: Record<string, string> = {
      ...this.authHeaders(token),
      "X-Idempotency-Key": params.idempotencyKey,
    };
    if (params.modelFingerprint) {
      headers["X-Model-Fingerprint"] = params.modelFingerprint;
    }

    const res = await this.fetchWithError(
      `${base}/translate/with-form/image/stream`,
      {
        method: "POST",
        headers,
        body: form,
        cache: "no-store",
        signal,
      }
    );

    const echo = res.headers.get("x-idempotency-key");
    if (echo !== null && echo !== params.idempotencyKey) {
      await res.body?.cancel().catch(() => undefined);
      throw new BackendApiError({category:"CONFLICT",message:"Unexpected response key",retryable:false});
    }
    return this.consumeStreamResponse(res, callbacks);
  }

  async attachJobStream(
    backendUrl: string,
    token: string,
    jobId: string,
    callbacks: StreamEventCallbacks = {},
    signal?: AbortSignal
  ): Promise<{
    jobId: string | null;
    subscriberId: string | null;
    modelFingerprint?: string | null;
    pngBytes: Uint8Array;
  }> {
    const base = normalizeAndValidateBackendUrl(backendUrl);
    const res = await this.fetchWithError(
      `${base}/jobs/${encodeURIComponent(jobId)}/stream`,
      {
        method: "GET",
        headers: this.authHeaders(token),
        cache: "no-store",
        signal,
      },
      jobId
    );
    if (res.headers.get("x-job-id") !== jobId) {
      await res.body?.cancel().catch(() => undefined);
      throw new BackendApiError({category:"CONFLICT",message:"Unexpected stream job ID",retryable:false});
    }
    return this.consumeStreamResponse(res, callbacks);
  }

  private async fetchWithError(
    url: string,
    init: RequestInit,
    jobId?: string
  ): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(url, { ...init, redirect: "error", credentials: "omit" });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new BackendApiError({
          category: "INTERRUPTED",
          message: "Backend request aborted",
          retryable: true,
          jobId,
        });
      }
      throw new BackendApiError({
        category: "SERVER_FAILURE",
        message: `Backend connection failed: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
        jobId,
      });
    }

    if (!res.ok) {
      const detail = await readErrorDetail(res);
      throw new BackendApiError(mapHttpStatusToError(res.status, detail, jobId));
    }
    return res;
  }

  private async consumeStreamResponse(
    res: Response,
    callbacks: StreamEventCallbacks
  ): Promise<{
    jobId: string | null;
    subscriberId: string | null;
    modelFingerprint?: string | null;
    pngBytes: Uint8Array;
  }> {
    const jobId = res.headers.get("x-job-id");
    const subscriberId = res.headers.get("x-subscriber-id");
    const idempotencyKey = res.headers.get("x-idempotency-key");
    const modelFingerprint = res.headers.get("x-model-fingerprint");
    await callbacks.onHeaders?.({ jobId, subscriberId, idempotencyKey, modelFingerprint });

    const parser = new StreamFrameParser();
    const decoder = new TextDecoder();

    const handleFrame = (status: number, payload: Uint8Array): void => {
      if (status === 1) {
        callbacks.onProgress?.(decoder.decode(payload));
      } else if (status === 3) {
        const pos = Number.parseInt(decoder.decode(payload), 10);
        if (Number.isFinite(pos)) {
          callbacks.onQueuePosition?.(pos);
        }
      } else if (status === 4) {
        callbacks.onWaiting?.();
      }
    };

    try {
      if (res.body) {
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              parser.push(value, (f) => handleFrame(f.status, f.payload));
            }
          }
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throw error;
        } finally {
          reader.releaseLock();
        }
      } else {
        const full = new Uint8Array(await res.arrayBuffer());
        parser.push(full, (f) => handleFrame(f.status, f.payload));
      }

      const terminal = parser.finish();
      if (terminal.status === 2) {
        const errText = decoder.decode(terminal.payload).trim() || "Translation failed";
        const isCancelled = errText.toLowerCase() === "job cancelled";
        throw new BackendApiError({
          category: isCancelled ? "CANCELLED" : "SERVER_FAILURE",
          message: errText,
          retryable: false,
          jobId: jobId ?? undefined,
        });
      }

      await validateTranslatedPng(terminal.payload, this.decodeValidator);
      return {
        jobId,
        subscriberId,
        modelFingerprint,
        pngBytes: terminal.payload,
      };
    } catch (err) {
      if (err instanceof BackendApiError) {
        throw err;
      }
      if (err instanceof StreamProtocolError) {
        throw new BackendApiError({
          category: "MALFORMED_STREAM",
          message: err.message,
          retryable: true,
          jobId: jobId ?? undefined,
        });
      }
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new BackendApiError({
          category: "INTERRUPTED",
          message: "Backend stream aborted",
          retryable: true,
          jobId: jobId ?? undefined,
        });
      }
      throw new BackendApiError({
        category: "MALFORMED_STREAM",
        message: `Stream read failed: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
        jobId: jobId ?? undefined,
      });
    }
  }
}
