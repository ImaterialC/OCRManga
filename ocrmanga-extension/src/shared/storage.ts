import {
  CANONICAL_OFFLINE_SUGOI_CONFIG,
  createDefaultSettings,
  normalizeAndValidateBackendUrl,
} from "./defaults";
import type { ExtensionSettings, JobLedgerEntry, OCRMangaConfig } from "./types";

const API_TOKEN_KEY = "ocrmanga_api_token";
const SETTINGS_KEY = "ocrmanga_settings";
const LEDGER_KEY = "ocrmanga_job_ledger";

let ledgerMutex: Promise<void> = Promise.resolve();

function isExtensionPageOrWorker(): boolean {
  if (typeof chrome === "undefined" || !chrome.runtime?.id) {
    return false;
  }
  // Service worker has no window/document; extension pages have chrome-extension: protocol.
  if (typeof window === "undefined") {
    return true;
  }
  return window.location?.protocol === "chrome-extension:";
}

/**
 * Enforces TRUSTED_CONTEXTS access level on chrome.storage.local (and session if supported)
 * BEFORE any sensitive credential read/write.
 */
export async function ensureTrustedStorageAccessLevel(): Promise<void> {
  if (!isExtensionPageOrWorker()) {
    throw new Error("Refusing privileged storage configuration outside trusted extension context");
  }
  if (typeof chrome.storage?.local?.setAccessLevel !== "function") {
    throw new Error("Trusted local storage unavailable");
  }
  await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  const sessionArea = chrome.storage?.session as
    | (chrome.storage.SessionStorageArea & {
        setAccessLevel?: (opts: { accessLevel: "TRUSTED_CONTEXTS" | "TRUSTED_AND_UNTRUSTED_CONTEXTS" }) => Promise<void>;
      })
    | undefined;
  if (sessionArea && typeof sessionArea.setAccessLevel === "function") {
    await sessionArea.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  }
}

export async function saveApiToken(token: string): Promise<void> {
  const cleaned = token.trim();
  if (!cleaned) {
    throw new Error("API token must not be empty");
  }
  await ensureTrustedStorageAccessLevel();
  await chrome.storage.local.set({ [API_TOKEN_KEY]: cleaned });
}

export async function loadApiToken(): Promise<string | null> {
  await ensureTrustedStorageAccessLevel();
  const data = await chrome.storage.local.get(API_TOKEN_KEY);
  const raw = data[API_TOKEN_KEY];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

export async function clearApiToken(): Promise<void> {
  await ensureTrustedStorageAccessLevel();
  await chrome.storage.local.remove(API_TOKEN_KEY);
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const defaults = createDefaultSettings();
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  const saved = data[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined;
  if (!saved || typeof saved !== "object") {
    return defaults;
  }

  let backendUrl = defaults.backendUrl;
  if (typeof saved.backendUrl === "string") {
    try {
      backendUrl = normalizeAndValidateBackendUrl(saved.backendUrl);
    } catch {
      backendUrl = defaults.backendUrl;
    }
  }

  const config: OCRMangaConfig = saved.config
    ? mergeConfigWithDefaults(saved.config)
    : structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG);

  return {
    backendUrl,
    config,
    pairedOrigin: typeof saved.pairedOrigin === "string" ? saved.pairedOrigin : null,
    pairedAt: typeof saved.pairedAt === "number" ? saved.pairedAt : null,
    lastModelFingerprint:
      typeof saved.lastModelFingerprint === "string" ? saved.lastModelFingerprint : null,
  };
}

export async function saveSettings(settings: ExtensionSettings): Promise<ExtensionSettings> {
  const normalized: ExtensionSettings = {
    backendUrl: normalizeAndValidateBackendUrl(settings.backendUrl),
    config: mergeConfigWithDefaults(settings.config),
    pairedOrigin: settings.pairedOrigin,
    pairedAt: settings.pairedAt,
    lastModelFingerprint: settings.lastModelFingerprint,
  };
  await chrome.storage.local.set({ [SETTINGS_KEY]: normalized });
  return normalized;
}

function mergeConfigWithDefaults(partial: Partial<OCRMangaConfig>): OCRMangaConfig {
  const base = structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG);
  return {
    ...base,
    ...partial,
    render: { ...base.render, ...(partial.render ?? {}) },
    upscale: { ...base.upscale, ...(partial.upscale ?? {}) },
    translator: { ...base.translator, ...(partial.translator ?? {}) },
    detector: { ...base.detector, ...(partial.detector ?? {}) },
    colorizer: { ...base.colorizer, ...(partial.colorizer ?? {}) },
    inpainter: { ...base.inpainter, ...(partial.inpainter ?? {}) },
    ocr: { ...base.ocr, ...(partial.ocr ?? {}) },
  };
}

function withLedgerLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = ledgerMutex.then(fn, fn);
  ledgerMutex = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export async function loadJobLedger(): Promise<Record<string, JobLedgerEntry>> {
  const data = await chrome.storage.session.get(LEDGER_KEY);
  const raw = data[LEDGER_KEY];
  if (!raw || typeof raw !== "object") {
    return {};
  }
  return raw as Record<string, JobLedgerEntry>;
}

export async function mutateJobLedger<T>(
  mutator: (ledger: Record<string, JobLedgerEntry>) => T | Promise<T>
): Promise<T> {
  return withLedgerLock(async () => {
    const ledger = await loadJobLedger();
    const result = await mutator(ledger);
    // Preserve active jobs. Bound terminal history and allow a reconnect window.
    const terminal = Object.values(ledger)
      .filter(e => ["completed", "failed", "cancelled"].includes(e.state))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    terminal.forEach((entry, index) => {
      if (index >= 128 || Date.now() - entry.updatedAt > 300_000) {
        delete ledger[entry.idempotencyKey];
      }
    });
    await chrome.storage.session.set({ [LEDGER_KEY]: ledger });
    return result;
  });
}

export async function markOtherWorkersReconciling(
  currentWorkerInstanceId: string
): Promise<JobLedgerEntry[]> {
  return mutateJobLedger((ledger) => {
    const stale: JobLedgerEntry[] = [];
    for (const entry of Object.values(ledger)) {
      if (
        entry.workerInstanceId !== currentWorkerInstanceId &&
        (entry.state === "submitting" ||
          entry.state === "queued" ||
          entry.state === "running" ||
          entry.state === "reconciling")
      ) {
        entry.state = "reconciling";
        entry.updatedAt = Date.now();
        stale.push(entry);
      }
    }
    return stale;
  });
}
