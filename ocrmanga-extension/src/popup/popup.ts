import { ContentPortClient } from "../content/client";
import { uint8ToBase64 } from "@shared/protocol";
import { normalizeAndValidateBackendUrl } from "@shared/defaults";
import type { TrustedRuntimeRequest, TrustedStatusResponse } from "@shared/types";
import { validateSourceUrl } from "@background/trust-validator";

const statusBanner = document.getElementById("status-banner") as HTMLDivElement;
const extOriginEl = document.getElementById("ext-origin") as HTMLSpanElement;
const pairingStateEl = document.getElementById("pairing-state") as HTMLSpanElement;
const offlineStateEl = document.getElementById("offline-state") as HTMLSpanElement;
const activeJobsEl = document.getElementById("active-jobs") as HTMLSpanElement;
const cacheSummaryEl = document.getElementById("cache-summary") as HTMLSpanElement;

const sugoiProviderEl = document.getElementById("sugoi-provider-val") as HTMLSpanElement;
const sugoiEndpointEl = document.getElementById("sugoi-endpoint-val") as HTMLSpanElement;
const sugoiReadyEl = document.getElementById("sugoi-ready-val") as HTMLSpanElement;
const sugoiModelEl = document.getElementById("sugoi-model-val") as HTMLSpanElement;
const sugoiFirewallEl = document.getElementById("sugoi-firewall-val") as HTMLSpanElement;
const sugoiTestBtn = document.getElementById("sugoi-test-btn") as HTMLButtonElement;
const sugoiStartBtn = document.getElementById("sugoi-start-btn") as HTMLButtonElement;

const pairForm = document.getElementById("pair-form") as HTMLFormElement;
const backendUrlInput = document.getElementById("backend-url") as HTMLInputElement;
const apiTokenInput = document.getElementById("api-token") as HTMLInputElement;
const toggleTokenBtn = document.getElementById("toggle-token-btn") as HTMLButtonElement;
const pairBtn = document.getElementById("pair-btn") as HTMLButtonElement;
const unpairBtn = document.getElementById("unpair-btn") as HTMLButtonElement;

const tabOriginLabel = document.getElementById("tab-origin-label") as HTMLDivElement;
const grantTabBtn = document.getElementById("grant-tab-btn") as HTMLButtonElement;
const revokeTabBtn = document.getElementById("revoke-tab-btn") as HTMLButtonElement;

const testTranslateBtn = document.getElementById("test-translate-btn") as HTMLButtonElement;
const reconcileBtn = document.getElementById("reconcile-btn") as HTMLButtonElement;
const openOptionsBtn = document.getElementById("open-options-btn") as HTMLButtonElement;
const syntheticPreview = document.getElementById("synthetic-preview") as HTMLImageElement;

let activeTabPattern: string | null = null;

function setBanner(kind: "ok" | "error" | "warn", text: string): void {
  statusBanner.className = `status-banner ${kind}`;
  statusBanner.textContent = text;
}

async function sendTrusted<T = TrustedStatusResponse>(
  req: TrustedRuntimeRequest
): Promise<T> {
  return (await chrome.runtime.sendMessage(req)) as T;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderStatus(res: TrustedStatusResponse): void {
  extOriginEl.textContent = res.extensionOrigin;
  backendUrlInput.value = res.settings.backendUrl;

  if (res.hasToken && res.healthDetails) {
    pairingStateEl.textContent = "Paired & Authenticated";
    offlineStateEl.textContent = res.healthDetails.offline_mode ? "Enabled" : "Online";
    unpairBtn.disabled = false;
    testTranslateBtn.disabled = false;
    setBanner(
      res.healthDetails.status === "ok" ? "ok" : "warn",
      `Backend ${res.healthDetails.status} (queue: ${res.healthDetails.queue_size}, slots: ${res.healthDetails.active_slots}/${res.healthDetails.max_queue_depth})`
    );
  } else if (res.hasToken) {
    pairingStateEl.textContent = "Token Stored (Backend Unreachable/Error)";
    offlineStateEl.textContent = "-";
    unpairBtn.disabled = false;
    testTranslateBtn.disabled = true;
    setBanner("error", res.error || "Paired token present, but backend check failed.");
  } else {
    pairingStateEl.textContent = "Not Paired";
    offlineStateEl.textContent = "-";
    unpairBtn.disabled = true;
    testTranslateBtn.disabled = true;
    setBanner(
      res.health ? "warn" : "error",
      res.health
        ? `Backend reachable (${res.health.status}). Enter API token to pair.`
        : res.error || "Backend offline."
    );
  }

  activeJobsEl.textContent = String(res.activeLedgerCount);
  if (res.cacheStats) {
    cacheSummaryEl.textContent = `${res.cacheStats.entryCount} items (${formatMb(res.cacheStats.totalBytes)} / ${formatMb(res.cacheStats.maxBytes)})`;
  }

  const sugoi = res.healthDetails?.sugoi;
  if (sugoi) {
    sugoiProviderEl.textContent = sugoi.provider;
    sugoiEndpointEl.textContent = sugoi.endpoint || "in-process";
    sugoiReadyEl.textContent = sugoi.verified
      ? "Verified & Ready"
      : sugoi.starting
        ? "Starting..."
        : sugoi.reachable
          ? "Reachable (Unverified)"
          : "Offline";
    sugoiModelEl.textContent = sugoi.model_info?.name
      ? `${sugoi.model_info.name} (${sugoi.model_info.device ?? "?"})`
      : "-";
    sugoiFirewallEl.textContent = sugoi.binds_wildcard
      ? sugoi.firewall_verified
        ? "Verified"
        : "Unverified (0.0.0.0)"
      : "Loopback";
    sugoiTestBtn.disabled = !res.hasToken;
    sugoiStartBtn.disabled = !res.hasToken || !sugoi.can_start;
  } else {
    sugoiProviderEl.textContent = "-";
    sugoiEndpointEl.textContent = "-";
    sugoiReadyEl.textContent = "-";
    sugoiModelEl.textContent = "-";
    sugoiFirewallEl.textContent = "-";
    sugoiTestBtn.disabled = true;
    sugoiStartBtn.disabled = true;
  }
}

async function refreshActiveTabPermission(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabPattern = null;
  grantTabBtn.disabled = true;
  revokeTabBtn.disabled = true;

  if (!tab?.url) {
    tabOriginLabel.textContent = "No active HTTP(S) tab URL available.";
    return;
  }

  try {
    const parsed = validateSourceUrl(tab.url);
    const pattern = `${parsed.protocol}//${parsed.hostname}/*`;
    activeTabPattern = pattern;
    const granted = await chrome.permissions.contains({ origins: [pattern] });
    tabOriginLabel.textContent = `${pattern} — ${granted ? "Granted" : "Not granted"}`;
    grantTabBtn.disabled = granted;
    revokeTabBtn.disabled = !granted;
  } catch (err) {
    tabOriginLabel.textContent =
      err instanceof Error ? err.message : "Origin is restricted and cannot be granted.";
  }
}

async function refreshAll(): Promise<void> {
  const status = await sendTrusted<TrustedStatusResponse>({ type: "get_status" });
  renderStatus(status);
  await refreshActiveTabPermission();
}

toggleTokenBtn.addEventListener("click", () => {
  const showing = apiTokenInput.type === "text";
  apiTokenInput.type = showing ? "password" : "text";
  toggleTokenBtn.setAttribute("aria-pressed", String(!showing));
  toggleTokenBtn.textContent = showing ? "Show" : "Hide";
});

pairForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  let normalizedUrl: string;
  try {
    normalizedUrl = normalizeAndValidateBackendUrl(backendUrlInput.value);
    backendUrlInput.setCustomValidity("");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid loopback backend URL";
    backendUrlInput.setCustomValidity(msg);
    backendUrlInput.reportValidity();
    return;
  }

  const token = apiTokenInput.value.trim();
  if (!token) {
    apiTokenInput.setCustomValidity("API token is required");
    apiTokenInput.reportValidity();
    return;
  }
  apiTokenInput.setCustomValidity("");

  pairBtn.disabled = true;
  setBanner("warn", "Pairing extension with local backend...");
  try {
    const res = await sendTrusted<TrustedStatusResponse>({
      type: "pair_backend",
      backendUrl: normalizedUrl,
      apiToken: token,
    });
    apiTokenInput.value = "";
    renderStatus(res);
  } catch (err) {
    setBanner("error", err instanceof Error ? err.message : String(err));
  } finally {
    pairBtn.disabled = false;
  }
});

unpairBtn.addEventListener("click", async () => {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "unpair_backend" });
  renderStatus(res);
});

grantTabBtn.addEventListener("click", async () => {
  if (!activeTabPattern) return;
  const granted = await chrome.permissions.request({ origins: [activeTabPattern] });
  setBanner(
    granted ? "ok" : "warn",
    granted ? `Granted access to ${activeTabPattern}` : `Permission denied for ${activeTabPattern}`
  );
  await refreshActiveTabPermission();
});

revokeTabBtn.addEventListener("click", async () => {
  if (!activeTabPattern) return;
  await chrome.permissions.remove({ origins: [activeTabPattern] });
  setBanner("ok", `Revoked access to ${activeTabPattern}`);
  await refreshActiveTabPermission();
});

testTranslateBtn.addEventListener("click", async () => {
  testTranslateBtn.disabled = true;
  setBanner("warn", "Running authenticated synthetic translation...");
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 96;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 96, 64);
    ctx.fillStyle = "#111";
    ctx.fillRect(8, 8, 80, 48);
    const client = new ContentPortClient();
    try {
      const result = await new Promise<{ bytes: Uint8Array; jobId: string | null; fromCache: boolean }>(
        (resolve, reject) => {
          client.requestTranslation({
            pageId: "synthetic",
            imageBase64: canvas.toDataURL("image/png").split(",")[1],
            callbacks: {
              onCompleted: resolve,
              onError: (error) => reject(new Error(error.message)),
            },
          });
        }
      );
      syntheticPreview.src = "data:image/png;base64," + uint8ToBase64(result.bytes);
      await syntheticPreview.decode();
      syntheticPreview.hidden = false;
      await refreshAll();
      setBanner("ok", result.fromCache ? "Synthetic PNG loaded from cache" :
        "Translated synthetic PNG, job " + (result.jobId ?? "unknown"));
    } finally {
      client.dispose();
    }
  } catch (error) {
    setBanner("error", error instanceof Error ? error.message : "Synthetic translation failed");
  } finally {
    testTranslateBtn.disabled = false;
  }
});

reconcileBtn.addEventListener("click", async () => {
  const res = await sendTrusted<TrustedStatusResponse>({ type: "reconcile_now" });
  renderStatus(res);
});

openOptionsBtn.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage();
});

sugoiTestBtn.addEventListener("click", async () => {
  sugoiTestBtn.disabled = true;
  setBanner("warn", "Testing Sugoi connection...");
  try {
    const res = await sendTrusted<TrustedStatusResponse>({ type: "test_sugoi_connection" });
    renderStatus(res);
    if (res.sugoiTestResult?.ok) {
      setBanner("ok", `Sugoi ready (${res.sugoiTestResult.latency_ms} ms)`);
    } else {
      setBanner("error", res.error || res.sugoiTestResult?.status?.error || "Sugoi test failed.");
    }
  } finally {
    sugoiTestBtn.disabled = false;
  }
});

sugoiStartBtn.addEventListener("click", async () => {
  sugoiStartBtn.disabled = true;
  setBanner("warn", "Starting external Sugoi service...");
  try {
    const res = await sendTrusted<TrustedStatusResponse>({ type: "start_sugoi_service" });
    renderStatus(res);
    if (res.sugoiStartResult?.ok) {
      setBanner(
        "ok",
        res.sugoiStartResult.already_running
          ? "Reused running external Sugoi server."
          : "External Sugoi server started and verified."
      );
    } else if (res.sugoiStartResult?.starting) {
      setBanner("warn", "Sugoi process launched (loading CUDA model)...");
    } else {
      setBanner("error", res.error || "Start Sugoi blocked or failed.");
    }
  } finally {
    sugoiStartBtn.disabled = false;
  }
});

void refreshAll();
