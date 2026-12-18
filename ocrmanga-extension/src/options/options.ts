import {
  SUGOI_PROVIDER_PRESETS,
  normalizeAndValidateBackendUrl,
  normalizeAndValidateSugoiEndpoint,
  validateOfflineSugoiConfig,
} from "@shared/defaults";
import type {
  OCRMangaConfig,
  SugoiProviderId,
  TrustedRuntimeRequest,
  TrustedStatusResponse,
} from "@shared/types";
import { validateSourceUrl } from "@background/trust-validator";

const statusEl = document.getElementById("options-status") as HTMLDivElement;
const extOriginEl = document.getElementById("opt-ext-origin") as HTMLSpanElement;
const modelFpEl = document.getElementById("opt-model-fp") as HTMLSpanElement;
const modelsInvEl = document.getElementById("opt-models-inv") as HTMLSpanElement;

const pairForm = document.getElementById("opt-pair-form") as HTMLFormElement;
const backendUrlInput = document.getElementById("opt-backend-url") as HTMLInputElement;
const apiTokenInput = document.getElementById("opt-api-token") as HTMLInputElement;
const toggleTokenBtn = document.getElementById("opt-toggle-token") as HTMLButtonElement;
const unpairBtn = document.getElementById("opt-unpair-btn") as HTMLButtonElement;
const refreshBtn = document.getElementById("opt-refresh-btn") as HTMLButtonElement;

const configForm = document.getElementById("opt-config-form") as HTMLFormElement;
const detectorSelect = document.getElementById("cfg-detector") as HTMLSelectElement;
const detectionSizeInput = document.getElementById("cfg-detection-size") as HTMLInputElement;
const ocrSelect = document.getElementById("cfg-ocr") as HTMLSelectElement;
const translatorSelect = document.getElementById("cfg-translator") as HTMLSelectElement;
const alignmentSelect = document.getElementById("cfg-alignment") as HTMLSelectElement;
const rtlCheckbox = document.getElementById("cfg-rtl") as HTMLInputElement;
const resetConfigBtn = document.getElementById("opt-reset-config-btn") as HTMLButtonElement;

const permForm = document.getElementById("opt-perm-form") as HTMLFormElement;
const originInput = document.getElementById("opt-origin-input") as HTMLInputElement;
const permsListEl = document.getElementById("opt-perms-list") as HTMLUListElement;

const sugoiStatusEl = document.getElementById("opt-sugoi-status") as HTMLSpanElement;
const sugoiModelEl = document.getElementById("opt-sugoi-model") as HTMLSpanElement;
const sugoiTrustEl = document.getElementById("opt-sugoi-trust") as HTMLSpanElement;
const sugoiFirewallEl = document.getElementById("opt-sugoi-firewall") as HTMLSpanElement;
const sugoiSourcesEl = document.getElementById("opt-sugoi-sources") as HTMLSpanElement;
const sugoiForm = document.getElementById("opt-sugoi-form") as HTMLFormElement;
const sugoiProviderSelect = document.getElementById("sugoi-provider") as HTMLSelectElement;
const sugoiLocationInput = document.getElementById("sugoi-location") as HTMLInputElement;
const sugoiEndpointInput = document.getElementById("sugoi-endpoint") as HTMLInputElement;
const sugoiAllowWildcardCheckbox = document.getElementById("sugoi-allow-wildcard") as HTMLInputElement;
const sugoiSaveBtn = document.getElementById("opt-sugoi-save-btn") as HTMLButtonElement;
const sugoiTestBtn = document.getElementById("opt-sugoi-test-btn") as HTMLButtonElement;
const sugoiStartBtn = document.getElementById("opt-sugoi-start-btn") as HTMLButtonElement;
const sugoiResetBtn = document.getElementById("opt-sugoi-reset-btn") as HTMLButtonElement;

const cacheSummaryEl = document.getElementById("opt-cache-summary") as HTMLDivElement;
const reconcileBtn = document.getElementById("opt-reconcile-btn") as HTMLButtonElement;
const clearCacheBtn = document.getElementById("opt-clear-cache-btn") as HTMLButtonElement;
const ledgerBody = document.getElementById("opt-ledger-body") as HTMLTableSectionElement;

let currentStatus: TrustedStatusResponse | null = null;

function setStatus(kind: "ok" | "error" | "warn", text: string): void {
  statusEl.className = `status-banner ${kind}`;
  statusEl.textContent = text;
}

async function sendTrusted<T = TrustedStatusResponse>(
  req: TrustedRuntimeRequest
): Promise<T> {
  return (await chrome.runtime.sendMessage(req)) as T;
}

function renderStatus(res: TrustedStatusResponse): void {
  if (!res?.settings) {
    setStatus("error", res?.error || "No response. Reload the extension and retry.");
    return;
  }
  currentStatus = res;
  extOriginEl.textContent = res.extensionOrigin;
  modelFpEl.textContent =
    res.healthDetails?.model_fingerprint ?? res.settings.lastModelFingerprint ?? "-";
  modelsInvEl.textContent = res.healthDetails
    ? JSON.stringify(res.healthDetails.installed_models)
    : "-";

  backendUrlInput.value = res.settings.backendUrl;
  unpairBtn.disabled = !res.hasToken;

  const sugoi = res.healthDetails?.sugoi;
  if (sugoi) {
    const stateLabel = sugoi.verified
      ? `Verified & Ready (PID ${sugoi.listener_pid ?? "local"})`
      : sugoi.starting
        ? "Starting (waiting for port readiness)"
        : sugoi.reachable
          ? `Reachable but Unverified (${sugoi.error || "ownership/model check failed"})`
          : `Offline (${sugoi.error || "not listening"})`;
    sugoiStatusEl.textContent = stateLabel;
    const mi = sugoi.model_info || {};
    sugoiModelEl.textContent = mi.name
      ? `${mi.name} (${mi.engine ?? "?"}, device=${mi.device ?? "?"}, ${mi.lang_pair ?? "ja->en"})`
      : "-";
    sugoiTrustEl.textContent = sugoi.location_valid
      ? sugoi.config_port_mismatch
        ? `Trusted root OK, but port mismatch with external config`
        : `Trusted root OK (${sugoi.ownership})`
      : sugoi.location_error || "Invalid installation path";
    sugoiFirewallEl.textContent = sugoi.binds_wildcard
      ? sugoi.firewall_verified
        ? `0.0.0.0 bound — Firewall Verified`
        : `0.0.0.0 bound — Firewall Unverified (${sugoi.firewall_blocking_rules?.[0] ?? sugoi.firewall_reason})`
      : sugoi.firewall_reason;
    const locked = new Set(sugoi.locked_fields ?? []);
    sugoiSourcesEl.textContent =
      Object.entries(sugoi.field_sources ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "-";

    sugoiProviderSelect.value = sugoi.provider;
    sugoiLocationInput.value = sugoi.location;
    sugoiEndpointInput.value = sugoi.endpoint;
    sugoiAllowWildcardCheckbox.checked = Boolean(sugoi.wildcard_start_approved);

    sugoiProviderSelect.disabled = locked.has("provider");
    sugoiLocationInput.disabled = locked.has("location") || sugoi.provider === "local";
    sugoiEndpointInput.disabled = locked.has("endpoint") || sugoi.provider === "local";
    sugoiSaveBtn.disabled = !res.hasToken;
    sugoiTestBtn.disabled = !res.hasToken;
    sugoiStartBtn.disabled = !res.hasToken || !sugoi.can_start;
    sugoiResetBtn.disabled = !res.hasToken || locked.size > 0;
  } else {
    sugoiStatusEl.textContent = res.hasToken ? "Unavailable (backend unreachable)" : "Pair backend to inspect";
    sugoiModelEl.textContent = "-";
    sugoiTrustEl.textContent = "-";
    sugoiFirewallEl.textContent = "-";
    sugoiSourcesEl.textContent = "-";
    sugoiSaveBtn.disabled = !res.hasToken;
    sugoiTestBtn.disabled = !res.hasToken || !res.health;
    sugoiStartBtn.disabled = true;
    sugoiResetBtn.disabled = !res.hasToken;
  }

  const cfg = res.settings.config;
  detectorSelect.value = cfg.detector.detector;
  detectionSizeInput.value = String(cfg.detector.detection_size);
  ocrSelect.value = cfg.ocr.ocr;
  translatorSelect.value = cfg.translator.translator;
  alignmentSelect.value = cfg.render.alignment;
  rtlCheckbox.checked = cfg.render.rtl;

  if (res.cacheStats) {
    const mb = (res.cacheStats.totalBytes / (1024 * 1024)).toFixed(2);
    const maxMb = (res.cacheStats.maxBytes / (1024 * 1024)).toFixed(0);
    cacheSummaryEl.textContent = `${res.cacheStats.entryCount} cached PNGs (${mb} MB / ${maxMb} MB cap)`;
  }

  ledgerBody.replaceChildren();
  for (const entry of res.ledgerEntries) {
    const tr = document.createElement("tr");
    const tdKey = document.createElement("td");
    tdKey.textContent = entry.idempotencyKey.slice(0, 12);
    const tdJob = document.createElement("td");
    tdJob.textContent = entry.jobId ?? "-";
    const tdState = document.createElement("td");
    tdState.textContent = entry.state;
    const tdInfo = document.createElement("td");
    tdInfo.textContent = entry.error
      ? `${entry.error.category}: ${entry.error.message}`
      : entry.lastProgress ?? "-";
    tr.append(tdKey, tdJob, tdState, tdInfo);
    ledgerBody.appendChild(tr);
  }

  if (res.hasToken && res.healthDetails) {
    setStatus(
      res.healthDetails.status === "ok" ? "ok" : "warn",
      `Paired. Backend ${res.healthDetails.status}; offline=${String(res.healthDetails.offline_mode)}; paired extensions=${res.healthDetails.paired_extension_count}`
    );
  } else if (res.hasToken) {
    setStatus("error", res.error || "Token stored, but backend details failed.");
  } else {
    setStatus("warn", res.error || "Extension not paired with backend token.");
  }
}

async function renderPermissions(): Promise<void> {
  const perms = await chrome.permissions.getAll();
  const nonLoopback = (perms.origins ?? []).filter(
    (p) =>
      !p.startsWith("http://127.0.0.1:") &&
      !p.startsWith("http://localhost:") &&
      !p.startsWith("http://[::1]:")
  );
  permsListEl.replaceChildren();
  if (nonLoopback.length === 0) {
    const li = document.createElement("li");
    li.textContent = "None granted yet.";
    permsListEl.appendChild(li);
    return;
  }

  for (const pattern of nonLoopback) {
    const li = document.createElement("li");
    li.textContent = `${pattern} `;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "danger";
    btn.textContent = "Revoke";
    btn.addEventListener("click", async () => {
      await chrome.permissions.remove({ origins: [pattern] });
      await renderPermissions();
      setStatus("ok", `Revoked ${pattern}`);
    });
    li.appendChild(btn);
    permsListEl.appendChild(li);
  }
}

async function refreshAll(): Promise<void> {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "get_status" });
  renderStatus(res);
  await renderPermissions();
}

toggleTokenBtn.addEventListener("click", () => {
  const showing = apiTokenInput.type === "text";
  apiTokenInput.type = showing ? "password" : "text";
  toggleTokenBtn.setAttribute("aria-pressed", String(!showing));
  toggleTokenBtn.textContent = showing ? "Show" : "Hide";
});

pairForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const url = normalizeAndValidateBackendUrl(backendUrlInput.value);
    const token = apiTokenInput.value.trim();
    if (!token) {
      setStatus("error", "API token is required.");
      return;
    }
    const res = await sendTrusted<TrustedStatusResponse>({
      type: "pair_backend",
      backendUrl: url,
      apiToken: token,
    });
    if (res?.hasToken) apiTokenInput.value = "";
    renderStatus(res);
  } catch (err) {
    setStatus("error", err instanceof Error ? err.message : String(err));
  }
});

unpairBtn.addEventListener("click", async () => {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "unpair_backend" });
  renderStatus(res);
});

refreshBtn.addEventListener("click", () => {
  void refreshAll().catch(err => setStatus("error", String(err)));
});

configForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentStatus) return;
  const nextConfig: OCRMangaConfig = structuredClone(currentStatus.settings.config);
  nextConfig.detector.detector = detectorSelect.value;
  nextConfig.detector.detection_size = Number(detectionSizeInput.value) || 2048;
  nextConfig.ocr.ocr = ocrSelect.value;
  nextConfig.translator.translator = translatorSelect.value;
  nextConfig.translator.target_lang = "ENG";
  nextConfig.render.alignment = alignmentSelect.value;
  nextConfig.render.rtl = rtlCheckbox.checked;

  const check = validateOfflineSugoiConfig(
    nextConfig,
    currentStatus.healthDetails?.installed_models
  );
  if (!check.valid) {
    setStatus("error", check.errors.join("; "));
    return;
  }

  const res = await sendTrusted<TrustedStatusResponse>({
    type: "save_config",
    config: nextConfig,
  });
  if (!res.ok && res.error) {
    setStatus("error", res.error);
    return;
  }
  renderStatus(res);
  setStatus("ok", "Saved verified offline Sugoi configuration.");
});

resetConfigBtn.addEventListener("click", async () => {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "reset_config" });
  renderStatus(res);
  setStatus("ok", "Reset configuration to canonical R2 offline Sugoi preset.");
});

permForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const raw = originInput.value.trim().replace(/\/\*$/, "");
    const url = validateSourceUrl(raw);
    const pattern = `${url.protocol}//${url.hostname}/*`;
    const granted = await chrome.permissions.request({ origins: [pattern] });
    originInput.value = "";
    await renderPermissions();
    setStatus(
      granted ? "ok" : "warn",
      granted ? `Granted ${pattern}` : `User denied permission for ${pattern}`
    );
  } catch (err) {
    setStatus("error", err instanceof Error ? err.message : String(err));
  }
});

reconcileBtn.addEventListener("click", async () => {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "reconcile_now" });
  renderStatus(res);
});

clearCacheBtn.addEventListener("click", async () => {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "clear_cache" });
  renderStatus(res);
});

sugoiProviderSelect.addEventListener("change", () => {
  const chosen = sugoiProviderSelect.value as SugoiProviderId;
  const preset = SUGOI_PROVIDER_PRESETS[chosen];
  if (chosen === "local") {
    sugoiLocationInput.value = "";
    sugoiEndpointInput.value = "";
    sugoiLocationInput.disabled = true;
    sugoiEndpointInput.disabled = true;
  } else {
    const locked = new Set(currentStatus?.healthDetails?.sugoi?.locked_fields ?? []);
    sugoiLocationInput.disabled = locked.has("location");
    sugoiEndpointInput.disabled = locked.has("endpoint");
    const knownLocations = new Set(Object.values(SUGOI_PROVIDER_PRESETS).map((p) => p.location));
    const knownEndpoints = new Set(Object.values(SUGOI_PROVIDER_PRESETS).map((p) => p.endpoint));
    if (!sugoiLocationInput.value.trim() || knownLocations.has(sugoiLocationInput.value.trim())) {
      sugoiLocationInput.value = preset.location;
    }
    if (!sugoiEndpointInput.value.trim() || knownEndpoints.has(sugoiEndpointInput.value.trim())) {
      sugoiEndpointInput.value = preset.endpoint;
    }
  }
});

sugoiForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const provider = sugoiProviderSelect.value as SugoiProviderId;
  let endpoint = "";
  let location = sugoiLocationInput.value.trim();
  if (provider === "local") {
    location = "";
  } else {
    try {
      endpoint = normalizeAndValidateSugoiEndpoint(sugoiEndpointInput.value);
    } catch (err) {
      setStatus("error", err instanceof Error ? err.message : String(err));
      return;
    }
  }
  const res = await sendTrusted<TrustedStatusResponse>({
    type: "save_sugoi_config",
    payload: {
      provider,
      location,
      endpoint,
      allow_unverified_wildcard_start: sugoiAllowWildcardCheckbox.checked,
    },
  });
  renderStatus(res);
  if (!res.ok && res.error) {
    setStatus("error", res.error);
  } else {
    setStatus("ok", `Saved Sugoi provider settings (${provider}).`);
  }
});

sugoiTestBtn.addEventListener("click", async () => {
  sugoiTestBtn.disabled = true;
  setStatus("warn", "Testing Sugoi connection...");
  try {
    const res = await sendTrusted<TrustedStatusResponse>({ type: "test_sugoi_connection" });
    if (!res.settings && currentStatus?.healthDetails) {
      const status = res.sugoiTestResult?.status;
      renderStatus({ ...currentStatus, ok: false, error: res.error,
        healthDetails: { ...currentStatus.healthDetails, sugoi: status } });
    } else {
      renderStatus(res);
    }
    if (res.sugoiTestResult?.ok) {
      const tr = res.sugoiTestResult.sample_translation ? ` ("${res.sugoiTestResult.sample_translation}")` : "";
      setStatus("ok", `Sugoi test passed in ${res.sugoiTestResult.latency_ms} ms${tr}.`);
    } else {
      setStatus("error", res.error || res.sugoiTestResult?.status?.error || "Sugoi connection test failed.");
    }
  } catch (err) {
    setStatus("error", err instanceof Error ? err.message : String(err));
  } finally {
    sugoiTestBtn.disabled = !currentStatus?.hasToken || !currentStatus.health;
  }
});

sugoiStartBtn.addEventListener("click", async () => {
  sugoiStartBtn.disabled = true;
  setStatus("warn", "Starting external Sugoi service...");
  try {
    const res = await sendTrusted<TrustedStatusResponse>({ type: "start_sugoi_service" });
    renderStatus(res);
    if (res.sugoiStartResult?.ok) {
      setStatus(
        "ok",
        res.sugoiStartResult.already_running
          ? "Reused already-running external Sugoi server."
          : "External Sugoi server started and verified."
      );
    } else if (res.sugoiStartResult?.starting) {
      setStatus("warn", "External Sugoi process launched and still loading CUDA model; click Refresh Status shortly.");
    } else {
      setStatus("error", res.error || "Failed to start external Sugoi service.");
    }
  } catch (err) {
    setStatus("error", err instanceof Error ? err.message : String(err));
  } finally {
    if (currentStatus) {
      sugoiStartBtn.disabled = !currentStatus.hasToken || !currentStatus.healthDetails?.sugoi?.can_start;
    }
  }
});

sugoiResetBtn.addEventListener("click", async () => {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "reset_sugoi_config" });
  renderStatus(res);
  if (!res.ok && res.error) {
    setStatus("error", res.error);
  } else {
    setStatus("ok", "Reset Sugoi provider settings to Sugoi-Toolkit defaults (127.0.0.1:14366).");
  }
});

void refreshAll().catch(err => setStatus("error", String(err)));
