import {
  MAX_RETRY_ATTEMPTS,
  PORT_RESULT_MAX_BYTES,
  validateOfflineSugoiConfig,
} from "@shared/defaults";
import { computeConfigHash, computeIdempotencyKey } from "@shared/hash";
import {
  buildChunkedPortMessages,
  type ImageDecodeValidator,
  PortTransferError,
} from "@shared/protocol";
import {
  loadApiToken,
  loadJobLedger,
  loadSettings,
  markOtherWorkersReconciling,
  mutateJobLedger,
} from "@shared/storage";
import type {
  ExtensionSettings,
  JobLedgerEntry,
  JobStatusResponse,
  PortClientMessage,
  PortServerMessage,
  StructuredError,
  SubscriberRef,
} from "@shared/types";
import { BackendApiClient, BackendApiError } from "./api-client";
import { ResultCacheDB } from "./cache-db";
import {
  acquireImageFromRequest,
  ImageAcquisitionError,
  type ImageFetchDependencies,
  TrustValidationError,
} from "./image-fetcher";
import type { PermissionChecker } from "./trust-validator";

export interface PortEndpoint {
  postMessage(message: PortServerMessage): void;
}

interface PortConnectionRecord {
  port: PortEndpoint;
  tabId: number;
  frameId: number;
  origin: string;
}

export interface JobCoordinatorDeps {
  apiClient?: BackendApiClient;
  cacheDb?: ResultCacheDB;
  fetchFn?: typeof fetch;
  permissionChecker?: PermissionChecker;
  decodeValidator?: ImageDecodeValidator;
  loadTokenFn?: () => Promise<string | null>;
  loadSettingsFn?: () => Promise<ExtensionSettings>;
  workerInstanceId?: string;
}

function toStructuredError(err: unknown): StructuredError {
  if (
    err instanceof BackendApiError ||
    err instanceof ImageAcquisitionError ||
    err instanceof TrustValidationError
  ) {
    return err.structured;
  }
  if (err instanceof PortTransferError) {
    return {
      category: err.code === "RESULT_OVER_CAP" ? "RESULT_OVER_CAP" : "INTERNAL",
      message: err.message,
      retryable: false,
    };
  }
  return {
    category: "INTERNAL",
    message: err instanceof Error ? err.message : String(err),
    retryable: false,
  };
}

export class JobCoordinator {
  readonly workerInstanceId: string;
  private readonly apiClient: BackendApiClient;
  private readonly cacheDb: ResultCacheDB;
  private readonly imageFetchDeps: ImageFetchDependencies;
  private readonly loadTokenFn: () => Promise<string | null>;
  private readonly loadSettingsFn: () => Promise<ExtensionSettings>;
  private readonly preparing = new Set<string>();

  private readonly ports = new Map<string, PortConnectionRecord>();
  private readonly inFlightJobs = new Map<string, Promise<void>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private reconcilePromise: Promise<void> | null = null;

  constructor(deps: JobCoordinatorDeps = {}) {
    this.workerInstanceId = deps.workerInstanceId ?? crypto.randomUUID();
    this.apiClient =
      deps.apiClient ??
      new BackendApiClient({
        fetchFn: deps.fetchFn,
        decodeValidator: deps.decodeValidator,
      });
    this.cacheDb =
      deps.cacheDb ??
      new ResultCacheDB({
        decodeValidator: deps.decodeValidator,
      });
    this.imageFetchDeps = {
      fetchFn: deps.fetchFn,
      permissionChecker: deps.permissionChecker,
      decodeBitmap: deps.decodeValidator
        ? async (bytes) => deps.decodeValidator!(bytes)
        : undefined,
    };
    this.loadTokenFn = deps.loadTokenFn ?? loadApiToken;
    this.loadSettingsFn = deps.loadSettingsFn ?? loadSettings;

  }

  registerPort(
    portId: string,
    port: PortEndpoint,
    meta: { tabId: number; frameId: number; origin: string }
  ): void {
    this.ports.set(portId, { port, ...meta });
  }

  async handlePortDisconnect(portId: string): Promise<void> {
    this.ports.delete(portId);
    // Detach only subscribers on this Port; NEVER cancel backend inference on disconnect.
    await mutateJobLedger((ledger) => {
      for (const entry of Object.values(ledger)) {
        for (const sub of entry.subscribers) {
          if (sub.portId === portId) {
            sub.detached = true;
          }
        }
      }
    });
  }

  async handlePortMessage(portId: string, msg: PortClientMessage): Promise<void> {
    const conn = this.ports.get(portId);
    if (!conn) {
      return;
    }

    if (msg.type === "translate_request") {
      const request = JSON.stringify([portId, msg.requestId]);
      if (this.preparing.has(request)) return;
      this.preparing.add(request);
      try {
        await this.handleTranslateRequest(portId, conn, msg);
      } catch (err) {
        this.safePost(portId, { type: "job_error", requestId: msg.requestId,
          pageId: msg.pageId, epoch: msg.epoch, jobId: null, error: toStructuredError(err) });
      } finally {
        this.preparing.delete(request);
      }
      return;
    }
    if (msg.type === "cancel_request") {
      this.preparing.delete(JSON.stringify([portId, msg.requestId]));
      await this.handleCancelRequest(portId, msg);
      return;
    }
    if (msg.type === "reconcile_page") {
      await this.handleReconcilePage(portId, conn, msg);
    }
  }

  /**
   * Cold-start / reconnect reconciliation: queries authoritative backend job state
   * BEFORE any retry decision. Never re-enqueues an active or retained job.
   */
  async reconcilePendingJobs(): Promise<void> {
    if (this.reconcilePromise) {
      return this.reconcilePromise;
    }
    this.reconcilePromise = (async () => {
      const staleEntries = await markOtherWorkersReconciling(this.workerInstanceId);
      for (const entry of staleEntries) {
        if (!this.inFlightJobs.has(entry.idempotencyKey)) {
          const task = this.reconcileSingleEntry(entry.idempotencyKey).finally(() => {
            this.inFlightJobs.delete(entry.idempotencyKey);
          });
          this.inFlightJobs.set(entry.idempotencyKey, task);
        }
      }
      await Promise.allSettled(Array.from(this.inFlightJobs.values()));
    })().finally(() => {
      this.reconcilePromise = null;
    });
    return this.reconcilePromise;
  }

  private async handleReconcilePage(
    portId: string,
    conn: PortConnectionRecord,
    msg: Extract<PortClientMessage, { type: "reconcile_page" }>
  ): Promise<void> {
    const keysToEnsure: string[] = [];
    const missing = new Set(msg.requestIds);
    const completedDeliveries: Array<{
      idempotencyKey: string;
      jobId: string | null;
      sub: SubscriberRef;
    }> = [];

    await mutateJobLedger((ledger) => {
      for (const entry of Object.values(ledger)) {
        for (const sub of entry.subscribers) {
          if (
            sub.tabId === conn.tabId && sub.frameId === conn.frameId &&
            sub.pageId === msg.pageId &&
            sub.epoch === msg.epoch &&
            msg.requestIds.includes(sub.requestId)
          ) {
            missing.delete(sub.requestId);
            sub.portId = portId;
            sub.detached = false;
            if (entry.state === "completed") {
              completedDeliveries.push({
                idempotencyKey: entry.idempotencyKey,
                jobId: entry.jobId,
                sub: { ...sub },
              });
            } else if (
              entry.state === "submitting" ||
              entry.state === "queued" ||
              entry.state === "running" ||
              entry.state === "reconciling"
            ) {
              keysToEnsure.push(entry.idempotencyKey);
            } else if ((entry.state === "failed" || entry.state === "cancelled") && entry.error) {
              this.safePost(portId, {
                type: "job_error",
                requestId: sub.requestId,
                pageId: sub.pageId,
                epoch: sub.epoch,
                jobId: entry.jobId,
                error: entry.error,
              });
            }
          }
        }
      }
    });

    for (const requestId of missing) {
      this.safePost(portId, { type: "job_error", requestId, pageId: msg.pageId,
        epoch: msg.epoch, jobId: null, error: { category: "INTERRUPTED",
          message: "Request not recorded before disconnect. Retry explicitly.", retryable: false } });
    }
    for (const item of completedDeliveries) {
      const cached = await this.cacheDb.get(item.idempotencyKey).catch(() => null);
      if (cached) {
        this.deliverPngToSubscriber(item.sub, item.jobId, cached, true);
      } else {
        keysToEnsure.push(item.idempotencyKey);
      }
    }

    for (const key of new Set(keysToEnsure)) {
      if (!this.inFlightJobs.has(key)) {
        const task = this.reconcileSingleEntry(key).finally(() => {
          this.inFlightJobs.delete(key);
        });
        this.inFlightJobs.set(key, task);
      }
    }
  }

  private async handleTranslateRequest(
    portId: string,
    conn: PortConnectionRecord,
    msg: Extract<PortClientMessage, { type: "translate_request" }>
  ): Promise<void> {
    const failImmediately = (error: StructuredError, jobId: string | null = null): void => {
      this.safePost(portId, {
        type: "job_error",
        requestId: msg.requestId,
        pageId: msg.pageId,
        epoch: msg.epoch,
        jobId,
        error,
      });
    };

    let settings: ExtensionSettings;
    let token: string | null;
    try {
      settings = await this.loadSettingsFn();
      token = await this.loadTokenFn();
    } catch (err) {
      failImmediately(toStructuredError(err));
      return;
    }

    if (!token) {
      failImmediately({
        category: "AUTHENTICATION",
        message: "Extension is not paired with local backend token",
        retryable: false,
      });
      return;
    }

    const configCheck = validateOfflineSugoiConfig(settings.config);
    if (!configCheck.valid) {
      failImmediately({
        category: "INVALID_INPUT",
        message: configCheck.errors.join("; "),
        retryable: false,
      });
      return;
    }

    let acquired;
    try {
      acquired = await acquireImageFromRequest(
        { sourceUrl: msg.sourceUrl, imageBase64: msg.imageBase64 },
        this.imageFetchDeps
      );
    } catch (err) {
      failImmediately(toStructuredError(err));
      return;
    }

    // A backend restart can change the installed models between two cache reads.
    const details = await this.apiClient.getHealthDetails(settings.backendUrl, token);
    const modelFingerprint = details.model_fingerprint;
    if (settings.config.translator.translator === "sugoi") {
      if (!details.sugoi) {
        failImmediately({ category: "SERVER_FAILURE", retryable: false,
          message: "Missing Sugoi identity. Restart the updated OCRManga backend." });
        return;
      }
      if (details.sugoi.verified !== true || details.sugoi.cache_identity_verified !== true) {
        failImmediately({
          category: "SERVER_FAILURE",
          retryable: false,
          message:
            details.sugoi.error ||
            `External Sugoi provider (${details.sugoi.provider}) is offline or unverified`,
        });
        return;
      }
    }
    const check = validateOfflineSugoiConfig(settings.config, details.installed_models);
    if (!check.valid || typeof modelFingerprint !== "string" || !modelFingerprint.trim()) {
      failImmediately({ category: "INVALID_INPUT", retryable: false,
        message: check.errors.join("; ") || "Missing backend model fingerprint" });
      return;
    }
    const stillPending = () => this.ports.get(portId) === conn &&
      this.preparing.has(JSON.stringify([portId, msg.requestId]));
    if (!stillPending()) return;

    const idempotencyKey = await computeIdempotencyKey(
      acquired.bytes,
      settings.config,
      modelFingerprint,
      "image"
    );
    const configHash = await computeConfigHash(settings.config);

    // 1. Check bounded persistent IndexedDB cache first
    try {
      const cached = await this.cacheDb.get(idempotencyKey).catch(() => null);
      if (!stillPending()) return;
      if (cached) {
        this.safePost(portId, {
          type: "job_accepted",
          requestId: msg.requestId,
          pageId: msg.pageId,
          epoch: msg.epoch,
          idempotencyKey,
          jobId: null,
          cached: true,
        });
        this.deliverPngToSubscriber(
          {
            requestId: msg.requestId,
            tabId: conn.tabId,
            frameId: conn.frameId,
            pageId: msg.pageId,
            epoch: msg.epoch,
            portId,
            detached: false,
          },
          null,
          cached,
          true
        );
        return;
      }
    } catch {
      // Cache read failure falls through safely to backend
    }

    const subscriber: SubscriberRef = {
      requestId: msg.requestId,
      tabId: conn.tabId,
      frameId: conn.frameId,
      pageId: msg.pageId,
      epoch: msg.epoch,
      portId,
      detached: false,
    };

    // 2. Deduplicate against active or reconciling ledger entries
    const decision = await mutateJobLedger((ledger) => {
      if (!stillPending()) return null;
      const existing = ledger[idempotencyKey];
      const now = Date.now();
      if (
        existing &&
        (existing.state === "submitting" ||
          existing.state === "queued" ||
          existing.state === "running" ||
          existing.state === "reconciling")
      ) {
        const dupSub = existing.subscribers.find((s) =>
          s.requestId === msg.requestId && s.tabId === conn.tabId && s.frameId === conn.frameId &&
          s.pageId === msg.pageId && s.epoch === msg.epoch);
        if (dupSub) {
          dupSub.portId = portId;
          dupSub.detached = false;
        } else {
          existing.subscribers.push(subscriber);
        }
        existing.updatedAt = now;
        return {
          mode: "attach" as const,
          jobId: existing.jobId,
          sameWorker: existing.workerInstanceId === this.workerInstanceId,
          state: existing.state,
          progress: existing.lastProgress,
          queuePosition: existing.queuePosition,
        };
      }

      ledger[idempotencyKey] = {
        idempotencyKey,
        jobId: null,
        subscriberId: null,
        workerInstanceId: this.workerInstanceId,
        state: "submitting",
        endpointKind: "image",
        modelFingerprint,
        configHash,
        subscribers: [subscriber],
        createdAt: now,
        updatedAt: now,
      };
      return { mode: "create" as const, jobId: null };
    });

    if (!decision) return;
    this.safePost(portId, {
      type: "job_accepted",
      requestId: msg.requestId,
      pageId: msg.pageId,
      epoch: msg.epoch,
      idempotencyKey,
      jobId: decision.jobId,
      cached: false,
    });

    if (decision.mode === "attach") {
      this.safePost(portId, {
        type: "job_status",
        requestId: msg.requestId,
        pageId: msg.pageId,
        epoch: msg.epoch,
        jobId: decision.jobId,
        state: decision.state,
        progressStage: decision.progress,
        queuePosition: decision.queuePosition,
      });

      if (!decision.sameWorker && !this.inFlightJobs.has(idempotencyKey)) {
        const task = this.reconcileSingleEntry(idempotencyKey).finally(() => {
          this.inFlightJobs.delete(idempotencyKey);
        });
        this.inFlightJobs.set(idempotencyKey, task);
      }
      return;
    }

    if (!this.inFlightJobs.has(idempotencyKey)) {
      const task = this.runSubmissionWithReconciliation(
        idempotencyKey,
        acquired.bytes,
        acquired.mimeType,
        settings,
        token,
        modelFingerprint
      ).finally(() => {
        this.inFlightJobs.delete(idempotencyKey);
      });
      this.inFlightJobs.set(idempotencyKey, task);
    }
  }

  private async handleCancelRequest(
    portId: string,
    msg: Extract<PortClientMessage, { type: "cancel_request" }>
  ): Promise<void> {
    const cancelOutcome = await mutateJobLedger((ledger) => {
      for (const entry of Object.values(ledger)) {
        const target = entry.subscribers.find(
          (s) => s.requestId === msg.requestId && s.portId === portId
        );
        if (!target) continue;
        target.detached = true;

        const remainingActive = entry.subscribers.filter((s) => !s.detached).length;
        return {
          idempotencyKey: entry.idempotencyKey,
          jobId: entry.jobId,
          subscriberId: entry.subscriberId,
          remainingActive,
          target: { ...target },
        };
      }
      return null;
    });

    if (!cancelOutcome) {
      return;
    }

    // Always notify only the requesting subscriber immediately
    this.safePost(portId, {
      type: "job_error",
      requestId: cancelOutcome.target.requestId,
      pageId: cancelOutcome.target.pageId,
      epoch: cancelOutcome.target.epoch,
      jobId: cancelOutcome.jobId,
      error: {
        category: "CANCELLED",
        message: "Translation request cancelled",
        retryable: false,
        jobId: cancelOutcome.jobId ?? undefined,
      },
    });

    // Preserve subscriber cancellation isolation: never cancel shared backend job if others remain
    if (cancelOutcome.remainingActive > 0) {
      return;
    }

    if (cancelOutcome.jobId) {
      try {
        const settings = await this.loadSettingsFn();
        const token = await this.loadTokenFn();
        if (token) {
          const res = await this.apiClient.cancelJob(
            settings.backendUrl,
            token,
            cancelOutcome.jobId,
            { subscriberId: cancelOutcome.subscriberId, force: false }
          );
          if (res.action !== "noop") {
            const controller = this.abortControllers.get(cancelOutcome.idempotencyKey);
            await mutateJobLedger((ledger) => {
              const entry = ledger[cancelOutcome.idempotencyKey];
              if (entry && entry.jobId === cancelOutcome.jobId && entry.state !== "completed" &&
                  !entry.subscribers.some((s) => !s.detached)) {
                controller?.abort();
                entry.error = { category: "CANCELLED", message: "Job cancelled", retryable: false };
                entry.state = "cancelled";
                entry.updatedAt = Date.now();
              }
            });
          }
        }
      } catch {
        // Best-effort backend cancel; stream/ledger cleanup still preserves safety
      }
    }
  }

  private async runSubmissionWithReconciliation(
    idempotencyKey: string,
    imageBytes: Uint8Array,
    mimeType: string,
    settings: ExtensionSettings,
    token: string,
    modelFingerprint?: string,
    allowRefresh = true
  ): Promise<void> {
    let attempt = 0;

    while (attempt <= MAX_RETRY_ATTEMPTS) {
      if (attempt > 0) {
        // Critical invariant: ALWAYS reconcile backend job identity/status BEFORE retrying!
        const reconciled = await this.tryReconcileBeforeRetry(
          idempotencyKey,
          settings.backendUrl,
          token
        );
        if (reconciled === "handled") {
          return;
        }
      }

      const ac = new AbortController();
      this.abortControllers.set(idempotencyKey, ac);

      try {
        const streamRes = await this.apiClient.submitTranslateStream(
          settings.backendUrl,
          token,
          {
            imageBytes,
            mimeType,
            config: settings.config,
            idempotencyKey,
            modelFingerprint,
          },
          this.buildStreamCallbacks(idempotencyKey),
          ac.signal
        );

        await this.handleCompletedPng(
          idempotencyKey,
          streamRes.jobId,
          streamRes.pngBytes,
          false,
          streamRes.modelFingerprint
        );
        return;
      } catch (err) {
        this.abortControllers.delete(idempotencyKey);
        const structured = toStructuredError(err);

        // If local cancel aborted the fetch, finalize cleanly without retrying
        if (structured.category === "CANCELLED" || ac.signal.aborted) {
          const entry = (await loadJobLedger())[idempotencyKey];
          if (ac.signal.aborted || entry?.state === "cancelled") {
            return;
          }
        }

        // Only a pre-admission fingerprint conflict permits one new identity.
        if (allowRefresh && structured.statusCode === 409 &&
            structured.message.startsWith("[model_fingerprint_mismatch]")) {
          try {
            const fresh = await this.apiClient.getHealthDetails(settings.backendUrl, token);
            const fp = fresh.model_fingerprint;
            const ready = settings.config.translator.translator !== "sugoi" ||
              (fresh.sugoi?.verified === true && fresh.sugoi.cache_identity_verified === true);
            if (ready && fp?.trim() && fp !== modelFingerprint &&
                validateOfflineSugoiConfig(settings.config, fresh.installed_models).valid) {
              const key = await computeIdempotencyKey(imageBytes, settings.config, fp);
              const moved = await mutateJobLedger(ledger => {
                const old = ledger[idempotencyKey];
                // Do not replay an accepted job, or overwrite a concurrent submission.
                if (!old || old.jobId || old.state !== "submitting" || ledger[key] ||
                    this.inFlightJobs.has(key) || !old.subscribers.some(sub => !sub.detached)) return null;
                delete ledger[idempotencyKey];
                ledger[key] = { ...old, idempotencyKey: key, modelFingerprint: fp, updatedAt: Date.now() };
                return old.subscribers;
              });
              if (moved) {
                for (const sub of moved) {
                  if (!sub.detached) this.safePost(sub.portId, {
                    type: "job_accepted", requestId: sub.requestId, pageId: sub.pageId,
                    epoch: sub.epoch, idempotencyKey: key, jobId: null, cached: false,
                  });
                }
                const task = this.runSubmissionWithReconciliation(
                  key, imageBytes, mimeType, settings, token, fp, false
                ).finally(() => { this.inFlightJobs.delete(key); });
                this.inFlightJobs.set(key, task);
                return task;
              }
            }
          } catch (refreshError) {
            await this.finalizeJobFailure(idempotencyKey, toStructuredError(refreshError));
            return;
          }
          await this.finalizeJobFailure(idempotencyKey, structured);
          return;
        }

        // Never retry 401/403/400/413/422/409/410/CANCELLED/RESULT_OVER_CAP
        if (!structured.retryable || attempt >= MAX_RETRY_ATTEMPTS) {
          await this.finalizeJobFailure(idempotencyKey, structured);
          return;
        }

        attempt += 1;
      } finally {
        this.abortControllers.delete(idempotencyKey);
      }
    }
  }

  private async tryReconcileBeforeRetry(
    idempotencyKey: string,
    backendUrl: string,
    token: string
  ): Promise<"handled" | "safe_to_resubmit"> {
    const ledger = await loadJobLedger();
    const entry = ledger[idempotencyKey];

    let status: JobStatusResponse;
    try {
      if (entry?.jobId) {
        try {
          status = await this.apiClient.getJobStatus(backendUrl, token, entry.jobId);
        } catch (error) {
          if (toStructuredError(error).statusCode !== 404) throw error;
          status = await this.apiClient.getJobByKey(backendUrl, token, idempotencyKey);
        }
      } else {
        status = await this.apiClient.getJobByKey(backendUrl, token, idempotencyKey);
      }
    } catch (err) {
      const failure = toStructuredError(err);
      if (failure.statusCode === 404) return "safe_to_resubmit";
      // An unavailable status endpoint is not confirmation that the job is absent.
      await this.finalizeJobFailure(idempotencyKey, failure);
      return "handled";
    }

    await this.consumeAuthoritativeJobStatus(idempotencyKey, backendUrl, token, status);
    return "handled";
  }

  private async reconcileSingleEntry(idempotencyKey: string): Promise<void> {
    const ledger = await loadJobLedger();
    const entry = ledger[idempotencyKey];
    if (!entry) return;

    const settings = await this.loadSettingsFn();
    const token = await this.loadTokenFn();
    if (!token) {
      await this.finalizeJobFailure(idempotencyKey, {
        category: "AUTHENTICATION",
        message: "Cannot reconcile pending job without backend token",
        retryable: false,
        jobId: entry.jobId ?? undefined,
      });
      return;
    }

    let status: JobStatusResponse;
    try {
      if (entry.jobId) {
        try {
          status = await this.apiClient.getJobStatus(settings.backendUrl, token, entry.jobId);
        } catch (error) {
          if (toStructuredError(error).statusCode !== 404) throw error;
          status = await this.apiClient.getJobByKey(settings.backendUrl, token, idempotencyKey);
        }
      } else {
        status = await this.apiClient.getJobByKey(settings.backendUrl, token, idempotencyKey);
      }
    } catch (err) {
      const structured = toStructuredError(err);
      if (structured.statusCode === 404) {
        await this.finalizeJobFailure(idempotencyKey, {
          category: "INTERRUPTED",
          message: "Pending translation job is no longer present on backend after restart",
          statusCode: 404,
          retryable: false,
          jobId: entry.jobId ?? undefined,
        });
        return;
      }
      await this.finalizeJobFailure(idempotencyKey, structured);
      return;
    }

    await this.consumeAuthoritativeJobStatus(
      idempotencyKey,
      settings.backendUrl,
      token,
      status
    );
  }

  private async consumeAuthoritativeJobStatus(
    idempotencyKey: string,
    backendUrl: string,
    token: string,
    status: JobStatusResponse
  ): Promise<void> {
    if (!status || typeof status.job_id !== "string" || !status.job_id ||
        !["queued", "running", "completed", "failed", "cancelled"].includes(status.status) ||
        (status.idempotency_key != null && status.idempotency_key !== idempotencyKey) ||
        (status.endpoint_kind != null && status.endpoint_kind !== "image")) {
      await this.finalizeJobFailure(idempotencyKey, {
        category: "CONFLICT", message: "Backend job identity mismatch", retryable: false,
      });
      return;
    }
    await mutateJobLedger((ledger) => {
      const entry = ledger[idempotencyKey];
      if (!entry) return;
      entry.jobId = status.job_id;
      entry.workerInstanceId = this.workerInstanceId;
      entry.queuePosition = status.queue_position;
      entry.lastProgress = status.progress_stage;
      entry.updatedAt = Date.now();
    });

    if (status.status === "completed") {
      if (status.result_available) {
        try {
          const pngBytes = await this.apiClient.getJobResult(
            backendUrl,
            token,
            status.job_id,
            status.model_fingerprint ?? undefined
          );
          await this.handleCompletedPng(
            idempotencyKey,
            status.job_id,
            pngBytes,
            false,
            status.model_fingerprint
          );
        } catch (err) {
          await this.finalizeJobFailure(idempotencyKey, toStructuredError(err));
        }
        return;
      }

      const cached = await this.cacheDb.get(idempotencyKey).catch(() => null);
      if (cached) {
        await this.handleCompletedPng(idempotencyKey, status.job_id, cached, true);
        return;
      }

      await this.finalizeJobFailure(idempotencyKey, {
        category: "RESULT_EXPIRED",
        message: "Completed backend job result expired before retrieval",
        statusCode: 410,
        retryable: false,
        jobId: status.job_id,
      });
      return;
    }

    if (status.status === "failed" || status.status === "cancelled") {
      await this.finalizeJobFailure(idempotencyKey, {
        category: status.status === "cancelled" ? "CANCELLED" : "SERVER_FAILURE",
        message: status.error_message || `Backend job ${status.status}`,
        retryable: false,
        jobId: status.job_id,
      });
      return;
    }

    // Active job (queued or running): attach to existing stream, never re-enqueue!
    const ac = new AbortController();
    this.abortControllers.set(idempotencyKey, ac);
    try {
      const res = await this.apiClient.attachJobStream(
        backendUrl,
        token,
        status.job_id,
        this.buildStreamCallbacks(idempotencyKey),
        ac.signal
      );
      await this.handleCompletedPng(
        idempotencyKey,
        res.jobId ?? status.job_id,
        res.pngBytes,
        false,
        res.modelFingerprint ?? status.model_fingerprint
      );
    } catch (err) {
      await this.finalizeJobFailure(idempotencyKey, toStructuredError(err));
    } finally {
      this.abortControllers.delete(idempotencyKey);
    }
  }

  private buildStreamCallbacks(idempotencyKey: string) {
    return {
      onHeaders: async (info: {
        jobId: string | null;
        subscriberId: string | null;
      }) => {
        await mutateJobLedger((ledger) => {
          const entry = ledger[idempotencyKey];
          if (!entry) return;
          if (info.jobId) entry.jobId = info.jobId;
          if (info.subscriberId) entry.subscriberId = info.subscriberId;
          entry.state = "queued";
          entry.updatedAt = Date.now();
        });
      },
      onQueuePosition: (pos: number) => {
        void mutateJobLedger((ledger) => {
          const entry = ledger[idempotencyKey];
          if (!entry) return;
          entry.state = "queued";
          entry.queuePosition = pos;
          entry.updatedAt = Date.now();
          this.broadcastStatus(entry);
        });
      },
      onWaiting: () => {
        void mutateJobLedger((ledger) => {
          const entry = ledger[idempotencyKey];
          if (!entry) return;
          entry.state = "running";
          entry.queuePosition = null;
          entry.updatedAt = Date.now();
          this.broadcastStatus(entry);
        });
      },
      onProgress: (stage: string) => {
        void mutateJobLedger((ledger) => {
          const entry = ledger[idempotencyKey];
          if (!entry) return;
          entry.state = "running";
          entry.lastProgress = stage;
          entry.updatedAt = Date.now();
          this.broadcastStatus(entry);
        });
      },
    };
  }

  private async handleCompletedPng(
    idempotencyKey: string,
    jobId: string | null,
    pngBytes: Uint8Array,
    alreadyCached = false,
    observedModelFingerprint?: string | null
  ): Promise<void> {
    // Reconcile backend 32 MB cap vs R2 25 MB Port cap explicitly: never truncate.
    if (pngBytes.byteLength > PORT_RESULT_MAX_BYTES) {
      await this.finalizeJobFailure(idempotencyKey, {
        category: "RESULT_OVER_CAP",
        message: `Translated PNG (${pngBytes.byteLength} bytes) exceeds 25 MB Port transfer limit (${PORT_RESULT_MAX_BYTES} bytes)`,
        retryable: false,
        jobId: jobId ?? undefined,
      });
      return;
    }

    // Keep the ledger active until the cache transaction settles so late joiners
    // are included in the final delivery snapshot.
    if (!alreadyCached) {
      const current = (await loadJobLedger())[idempotencyKey];
      if (!current) return;
      const fpMatches =
        Boolean(current.modelFingerprint) &&
        observedModelFingerprint === current.modelFingerprint;
      if (fpMatches) {
        await this.cacheDb.put(idempotencyKey, pngBytes, {
          modelFingerprint: current.modelFingerprint, configHash: current.configHash,
        }).catch(() => false);
      }
    }
    const entry = await mutateJobLedger((ledger) => {
      const rec = ledger[idempotencyKey];
      if (!rec) return null;
      rec.jobId = jobId ?? rec.jobId;
      rec.state = "completed";
      rec.error = undefined;
      rec.updatedAt = Date.now();
      return {
        ...rec,
        subscribers: rec.subscribers.map((s) => ({ ...s })),
      };
    });

    if (!entry) return;

    for (const sub of entry.subscribers) {
      if (!sub.detached) {
        this.deliverPngToSubscriber(sub, entry.jobId, pngBytes, alreadyCached);
      }
    }
  }

  private async finalizeJobFailure(
    idempotencyKey: string,
    error: StructuredError
  ): Promise<void> {
    const entry = await mutateJobLedger((ledger) => {
      const rec = ledger[idempotencyKey];
      if (!rec) return null;
      rec.state = error.category === "CANCELLED" ? "cancelled" : "failed";
      rec.error = error;
      rec.updatedAt = Date.now();
      return {
        ...rec,
        subscribers: rec.subscribers.map((s) => ({ ...s })),
      };
    });

    if (!entry) return;

    for (const sub of entry.subscribers) {
      if (!sub.detached) {
        this.safePost(sub.portId, {
          type: "job_error",
          requestId: sub.requestId,
          pageId: sub.pageId,
          epoch: sub.epoch,
          jobId: entry.jobId,
          error,
        });
      }
    }
  }

  private deliverPngToSubscriber(
    sub: SubscriberRef,
    jobId: string | null,
    pngBytes: Uint8Array,
    fromCache: boolean
  ): void {
    try {
      const messages = buildChunkedPortMessages({
        transferId: crypto.randomUUID(),
        requestId: sub.requestId,
        pageId: sub.pageId,
        epoch: sub.epoch,
        jobId,
        bytes: pngBytes,
        fromCache,
      });
      for (const msg of messages) {
        this.safePost(sub.portId, msg);
      }
    } catch (err) {
      this.safePost(sub.portId, {
        type: "job_error",
        requestId: sub.requestId,
        pageId: sub.pageId,
        epoch: sub.epoch,
        jobId,
        error: toStructuredError(err),
      });
    }
  }

  private broadcastStatus(entry: JobLedgerEntry): void {
    for (const sub of entry.subscribers) {
      if (!sub.detached) {
        this.safePost(sub.portId, {
          type: "job_status",
          requestId: sub.requestId,
          pageId: sub.pageId,
          epoch: sub.epoch,
          jobId: entry.jobId,
          state: entry.state,
          progressStage: entry.lastProgress,
          queuePosition: entry.queuePosition,
        });
      }
    }
  }

  private safePost(portId: string, msg: PortServerMessage): void {
    const conn = this.ports.get(portId);
    if (!conn) return;
    try {
      conn.port.postMessage(msg);
    } catch {
      // Port closed concurrently; disconnect listener handles detachment
    }
  }
}
