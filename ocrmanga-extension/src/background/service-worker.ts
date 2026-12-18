import {
  CANONICAL_OFFLINE_SUGOI_CONFIG,
  normalizeAndValidateBackendUrl,
  validateOfflineSugoiConfig,
} from "@shared/defaults";
import { computeConfigHash, computeIdempotencyKey } from "@shared/hash";
import { PORT_NAME, uint8ToBase64 } from "@shared/protocol";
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

async function syncDynamicContentScriptRegistration(): Promise<void> {
  if (!chrome.scripting?.getRegisteredContentScripts || !chrome.permissions?.getAll) {
    return;
  }
  const perms = await chrome.permissions.getAll();
  const nonLoopbackOrigins = (perms.origins ?? []).filter((pattern) => {
    return (
      !pattern.startsWith("http://127.0.0.1:") &&
      !pattern.startsWith("http://localhost:") &&
      !pattern.startsWith("http://[::1]:")
    );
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

async function buildSyntheticPngBytes(width = 96, height = 64): Promise<Uint8Array> {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#111111";
      ctx.fillRect(8, 8, width - 16, height - 16);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      return new Uint8Array(await blob.arrayBuffer());
    }
  }
  // Fallback: minimal valid 1x1 white PNG
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
    0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
    0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00,
    0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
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

  if (req.type === "test_translate_synthetic") {
    const settings = await loadSettings();
    const token = await loadTokenOrThrow();
    const png = await buildSyntheticPngBytes(req.width ?? 96, req.height ?? 64);
    const details = await apiClient.getHealthDetails(settings.backendUrl, token);
    const key = await computeIdempotencyKey(
      png,
      settings.config,
      details.model_fingerprint,
      "image"
    );
    const configHash = await computeConfigHash(settings.config);
    const result = await apiClient.submitTranslateStream(settings.backendUrl, token, {
      imageBytes: png,
      mimeType: "image/png",
      config: settings.config,
      idempotencyKey: key,
    });
    await cacheDb.put(key, result.pngBytes, {
      modelFingerprint: details.model_fingerprint,
      configHash,
    });
    return {
      ok: true,
      jobId: result.jobId,
      idempotencyKey: key,
      resultBytes: result.pngBytes.byteLength,
      previewBase64: uint8ToBase64(result.pngBytes),
    };
  }

  return { ok: false, error: "Unsupported runtime request" };
}

async function loadTokenOrThrow(): Promise<string> {
  const token = await loadApiToken();
  if (!token) {
    throw new Error("Extension is not paired with local backend token");
  }
  return token;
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
  const queuedMessages: PortClientMessage[] = [];

  port.onMessage.addListener((rawMsg: unknown) => {
    const msg = rawMsg as PortClientMessage;
    if (!validated) {
      queuedMessages.push(msg);
      return;
    }
    void coordinator.handlePortMessage(portId, msg);
  });

  port.onDisconnect.addListener(() => {
    void coordinator.handlePortDisconnect(portId);
  });

  void (async () => {
    try {
      const senderMeta = await validatePortSender(port);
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
