import {
  CANONICAL_OFFLINE_SUGOI_CONFIG,
  MAX_UPLOAD_BYTES,
  SUGOI_PROVIDER_PRESETS,
  normalizeAndValidateBackendUrl,
  normalizeAndValidateSugoiEndpoint,
  validateOfflineSugoiConfig,
} from "@shared/defaults";
import { PORT_NAME } from "@shared/protocol";
import {
  clearApiToken,
  ensureTrustedStorageAccessLevel,
  loadApiToken,
  loadJobLedger,
  loadSettings,
  saveApiToken,
  saveSettings,
} from "@shared/storage";
import type {
  PortClientMessage,
  TrustedRuntimeRequest,
  TrustedStatusResponse,
} from "@shared/types";
import { BackendApiClient, BackendApiError } from "./api-client";
import { ResultCacheDB } from "./cache-db";
import { JobCoordinator } from "./job-coordinator";
import { TrustValidationError, validatePortSender } from "./trust-validator";

const RECONCILE_ALARM_NAME = "ocrmanga-reconcile";
const DYNAMIC_CONTENT_SCRIPT_ID = "ocrmanga-m2-content-client";

const apiClient = new BackendApiClient();
const cacheDb = new ResultCacheDB();
const coordinator = new JobCoordinator({ apiClient, cacheDb });

let registrationQueue = Promise.resolve();
function syncDynamicContentScriptRegistration(): Promise<void> {
  registrationQueue = registrationQueue.then(updateScripts, updateScripts);
  return registrationQueue;
}

async function updateScripts(): Promise<void> {
  if (!chrome.scripting?.getRegisteredContentScripts || !chrome.permissions?.getAll) {
    return;
  }
  const perms = await chrome.permissions.getAll();
  const nonLoopbackOrigins = (perms.origins ?? []).filter((pattern) => {
    try {
      const url = new URL(pattern);
      return !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    } catch {
      return false;
    }
  });

  const existing = await chrome.scripting.getRegisteredContentScripts({
    ids: [DYNAMIC_CONTENT_SCRIPT_ID],
  });
  if (existing.length > 0) {
    await chrome.scripting.unregisterContentScripts({
      ids: [DYNAMIC_CONTENT_SCRIPT_ID],
    });
  }

  if (nonLoopbackOrigins.length > 0) {
    await chrome.scripting.registerContentScripts([
      {
        id: DYNAMIC_CONTENT_SCRIPT_ID,
        matches: nonLoopbackOrigins,
        js: ["content/client.js"],
        runAt: "document_idle",
      },
    ]);
  }
}

async function initializeWorker(): Promise<void> {
  await ensureTrustedStorageAccessLevel();
  await syncDynamicContentScriptRegistration().catch(() => undefined);
  await coordinator.reconcilePendingJobs().catch(() => undefined);
}

function isTrustedUiSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) {
    return false;
  }
  if (!sender.url) {
    return false;
  }
  try {
    const u = new URL(sender.url);
    return u.protocol === "chrome-extension:" && u.host === chrome.runtime.id;
  } catch {
    return false;
  }
}

async function handleTrustedRequest(
  req: TrustedRuntimeRequest
): Promise<TrustedStatusResponse | Record<string, unknown>> {
  await ensureTrustedStorageAccessLevel();
  const extensionOrigin = `chrome-extension://${chrome.runtime.id}`;

  if (req.type === "get_status") {
    const settings = await loadSettings();
    const token = await loadApiToken();
    const ledger = await loadJobLedger();
    const ledgerEntries = Object.values(ledger).sort((a, b) => b.updatedAt - a.updatedAt);
    const activeLedgerCount = ledgerEntries.filter(
      (e) =>
        e.state === "submitting" ||
        e.state === "queued" ||
        e.state === "running" ||
        e.state === "reconciling"
    ).length;
    const cacheStats = await cacheDb.getStats().catch(() => undefined);

    let health;
    let healthDetails;
    let statusError: string | undefined;
    try {
      health = await apiClient.checkHealth(settings.backendUrl);
      if (token) {
        healthDetails = await apiClient.getHealthDetails(settings.backendUrl, token);
        if (
          healthDetails.model_fingerprint &&
          healthDetails.model_fingerprint !== settings.lastModelFingerprint
        ) {
          await saveSettings({
            ...settings,
            lastModelFingerprint: healthDetails.model_fingerprint,
          });
        }
      }
    } catch (err) {
      statusError =
        err instanceof BackendApiError
          ? err.structured.message
          : err instanceof Error
            ? err.message
            : String(err);
    }

    return {
      ok: !statusError,
      error: statusError,
      extensionOrigin,
      hasToken: Boolean(token),
      settings: await loadSettings(),
      health,
      healthDetails,
      activeLedgerCount,
      ledgerEntries: ledgerEntries.slice(0, 20),
      cacheStats,
    };
  }

  if (req.type === "pair_backend") {
    const normalizedUrl = normalizeAndValidateBackendUrl(req.backendUrl);
    const token = req.apiToken.trim();
    if (!token) {
      throw new Error("API token is required");
    }
    const pairRes = await apiClient.pairExtension(normalizedUrl, token);
    const details = await apiClient.getHealthDetails(normalizedUrl, token);
    await saveApiToken(token);
    const current = await loadSettings();
    await saveSettings({
      ...current,
      backendUrl: normalizedUrl,
      pairedOrigin: pairRes.origin,
      pairedAt: Date.now(),
      lastModelFingerprint: pairRes.model_fingerprint || details.model_fingerprint,
    });
    return handleTrustedRequest({ type: "get_status" });
  }

  if (req.type === "unpair_backend") {
    await clearApiToken();
    const current = await loadSettings();
    await saveSettings({
      ...current,
      pairedOrigin: null,
      pairedAt: null,
    });
    return handleTrustedRequest({ type: "get_status" });
  }

  if (req.type === "save_config") {
    const current = await loadSettings();
    const token = await loadApiToken();
    let inventory;
    if (token) {
      try {
        const details = await apiClient.getHealthDetails(current.backendUrl, token);
        inventory = details.installed_models;
      } catch {
        // Fallback to static offline rules when backend is stopped
      }
    }
    const validation = validateOfflineSugoiConfig(req.config, inventory);
    if (!validation.valid) {
      return { ok: false, error: validation.errors.join("; ") };
    }
    await saveSettings({ ...current, config: req.config });
    return handleTrustedRequest({ type: "get_status" });
  }

  if (req.type === "reset_config") {
    const current = await loadSettings();
    await saveSettings({
      ...current,
      config: structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG),
    });
    return handleTrustedRequest({ type: "get_status" });
  }

  if (req.type === "save_sugoi_config") {
    const current = await loadSettings();
    const token = await loadApiToken();
    if (!token) {
      return { ok: false, error: "Backend API token is required before saving Sugoi provider settings." };
    }
    const payload = { ...req.payload };
    if (payload.provider !== "local" && !payload.reset_defaults) {
      payload.endpoint = normalizeAndValidateSugoiEndpoint(payload.endpoint);
    }
    try {
      await apiClient.saveSugoiConfig(current.backendUrl, token, payload);
      return handleTrustedRequest({ type: "get_status" });
    } catch (err) {
      const msg = err instanceof BackendApiError ? err.structured.message : err instanceof Error ? err.message : String(err);
      const st = await handleTrustedRequest({ type: "get_status" }) as TrustedStatusResponse;
      return { ...st, ok: false, error: msg };
    }
  }

  if (req.type === "reset_sugoi_config") {
    const current = await loadSettings();
    const token = await loadApiToken();
    if (!token) {
      return { ok: false, error: "Backend API token is required before resetting Sugoi provider settings." };
    }
    const preset = SUGOI_PROVIDER_PRESETS.sugoi_toolkit;
    try {
      await apiClient.saveSugoiConfig(current.backendUrl, token, {
        provider: "sugoi_toolkit",
        location: preset.location,
        endpoint: preset.endpoint,
        allow_unverified_wildcard_start: false,
        reset_defaults: true,
      });
      return handleTrustedRequest({ type: "get_status" });
    } catch (err) {
      const msg = err instanceof BackendApiError ? err.structured.message : err instanceof Error ? err.message : String(err);
      const st = await handleTrustedRequest({ type: "get_status" }) as TrustedStatusResponse;
      return { ...st, ok: false, error: msg };
    }
  }

  if (req.type === "test_sugoi_connection") {
    const current = await loadSettings();
    const token = await loadApiToken();
    if (!token) {
      return { ok: false, error: "Backend API token is required to test Sugoi connection." };
    }
    try {
      const testRes = await apiClient.testSugoiConnection(current.backendUrl, token);
      const st = await handleTrustedRequest({ type: "get_status" }) as TrustedStatusResponse;
      return { ...st, sugoiTestResult: testRes };
    } catch (err) {
      const msg = err instanceof BackendApiError ? err.structured.message : err instanceof Error ? err.message : String(err);
      const st = await handleTrustedRequest({ type: "get_status" }) as TrustedStatusResponse;
      return { ...st, ok: false, error: msg };
    }
  }

  if (req.type === "start_sugoi_service") {
    const current = await loadSettings();
    const token = await loadApiToken();
    if (!token) {
      return { ok: false, error: "Backend API token is required to start external Sugoi service." };
    }
    try {
      const startRes = await apiClient.startSugoiService(current.backendUrl, token);
      const st = await handleTrustedRequest({ type: "get_status" }) as TrustedStatusResponse;
      return { ...st, sugoiStartResult: startRes };
    } catch (err) {
      const msg = err instanceof BackendApiError ? err.structured.message : err instanceof Error ? err.message : String(err);
      const st = await handleTrustedRequest({ type: "get_status" }) as TrustedStatusResponse;
      return { ...st, ok: false, error: msg };
    }
  }

  if (req.type === "reconcile_now") {
    await coordinator.reconcilePendingJobs();
    return handleTrustedRequest({ type: "get_status" });
  }

  if (req.type === "get_cache_stats") {
    return { ok: true, cacheStats: await cacheDb.getStats() };
  }

  if (req.type === "clear_cache") {
    await cacheDb.clear();
    return handleTrustedRequest({ type: "get_status" });
  }

  return { ok: false, error: "Unsupported runtime request" };
}

// --- Top-level synchronous MV3 listener registration ---

chrome.runtime.onInstalled.addListener(() => {
  void initializeWorker();
  chrome.alarms.create(RECONCILE_ALARM_NAME, { periodInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(() => {
  void initializeWorker();
  chrome.alarms.create(RECONCILE_ALARM_NAME, { periodInMinutes: 1 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONCILE_ALARM_NAME) {
    void coordinator.reconcilePendingJobs();
  }
});

chrome.permissions.onAdded.addListener(() => {
  void syncDynamicContentScriptRegistration();
});

chrome.permissions.onRemoved.addListener(() => {
  void syncDynamicContentScriptRegistration();
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) {
    port.disconnect();
    return;
  }

  const portId = crypto.randomUUID();
  let validated = false;
  let closed = false;
  const queuedMessages: PortClientMessage[] = [];

  port.onMessage.addListener((rawMsg: unknown) => {
    if (closed) return;
    const msg = rawMsg as PortClientMessage;
    if (!msg || typeof msg.pageId !== "string" || msg.pageId.length > 512 ||
        !Number.isSafeInteger(msg.epoch) || msg.epoch < 0 ||
        !["translate_request", "cancel_request", "reconcile_page"].includes(msg.type) ||
        (msg.type === "reconcile_page"
          ? !Array.isArray(msg.requestIds) || msg.requestIds.length > 256 ||
            msg.requestIds.some(id => typeof id !== "string" || id.length > 128)
          : typeof msg.requestId !== "string" || msg.requestId.length > 128) ||
        (msg.type === "translate_request" && msg.imageBase64 !== undefined &&
          (typeof msg.imageBase64 !== "string" || msg.imageBase64.length > Math.ceil(MAX_UPLOAD_BYTES / 3) * 4)) ||
        (msg.type === "translate_request" && msg.sourceUrl !== undefined &&
          (typeof msg.sourceUrl !== "string" || msg.sourceUrl.length > 8192))) {
      port.disconnect();
      closed = true;
      queuedMessages.length = 0;
      void coordinator.handlePortDisconnect(portId);
      return;
    }
    if (!validated) {
      if (queuedMessages.length >= 16) {
        closed = true;
        queuedMessages.length = 0;
        port.disconnect();
        return;
      }
      queuedMessages.push(msg);
      return;
    }
    void coordinator.handlePortMessage(portId, msg);
  });

  port.onDisconnect.addListener(() => {
    closed = true;
    queuedMessages.length = 0;
    void coordinator.handlePortDisconnect(portId);
  });

  void (async () => {
    try {
      const senderMeta = await validatePortSender(port);
      if (closed) return;
      coordinator.registerPort(portId, port, senderMeta);
      validated = true;
      for (const pending of queuedMessages.splice(0, queuedMessages.length)) {
        await coordinator.handlePortMessage(portId, pending);
      }
    } catch (err) {
      try {
        if (err instanceof TrustValidationError) {
          port.postMessage({
            type: "job_error",
            requestId: "",
            pageId: "",
            epoch: -1,
            jobId: null,
            error: err.structured,
          });
        }
      } catch {
        // Ignore postMessage failure on untrusted/closing port
      }
      port.disconnect();
    }
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Strictly reject any runtime.sendMessage from non-extension contexts (e.g. content scripts)
  if (!isTrustedUiSender(sender)) {
    sendResponse({ ok: false, error: "Forbidden sender context" });
    return false;
  }

  (async () => {
    try {
      const result = await handleTrustedRequest(message as TrustedRuntimeRequest);
      sendResponse(result);
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
  return true;
});

void initializeWorker();
