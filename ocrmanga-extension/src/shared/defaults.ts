import type {
  ExtensionSettings,
  InstalledModelsInventory,
  OCRMangaConfig,
  SugoiProviderId,
} from "./types";

export const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";

export const SUGOI_PROVIDER_PRESETS: Record<
  SugoiProviderId,
  { label: string; location: string; endpoint: string }
> = {
  sugoi_toolkit: {
    label: "Sugoi-Toolkit (Primary — 127.0.0.1:14366)",
    location: "C:\\Tool\\Sugoi-Toolkit",
    endpoint: "http://127.0.0.1:14366",
  },
  yojet: {
    label: "YOJET (Optional — 127.0.0.1:14467)",
    location: "C:\\Tool\\YOJET",
    endpoint: "http://127.0.0.1:14467",
  },
  local: {
    label: "Local CT2 (Temporary Rollback)",
    location: "",
    endpoint: "",
  },
};

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 40_000_000;
export const MAX_IMAGE_EDGE = 16_384;
export const MAX_CONFIG_BYTES = 256 * 1024;

export const BACKEND_RESULT_MAX_BYTES = 32 * 1024 * 1024;
export const PORT_RESULT_MAX_BYTES = 25 * 1024 * 1024;
export const PORT_CHUNK_BYTES = 1024 * 1024;

export const INDEXEDDB_MAX_BYTES = 250 * 1024 * 1024;
export const MAX_REDIRECT_HOPS = 5;
export const MAX_RETRY_ATTEMPTS = 2;

export const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export const CANONICAL_OFFLINE_SUGOI_CONFIG: OCRMangaConfig = {
  filter_text: null,
  render: {
    renderer: "default",
    alignment: "auto",
    disable_font_border: false,
    font_size_offset: 0,
    font_size_minimum: -1,
    direction: "auto",
    uppercase: false,
    lowercase: false,
    gimp_font: "Sans-serif",
    no_hyphenation: false,
    font_color: null,
    line_spacing: null,
    font_size: null,
    rtl: true,
  },
  upscale: {
    upscaler: "esrgan",
    revert_upscaling: false,
    upscale_ratio: null,
  },
  translator: {
    translator: "sugoi",
    target_lang: "ENG",
    no_text_lang_skip: false,
    skip_lang: null,
    gpt_config: null,
    translator_chain: null,
    selective_translation: null,
    enable_post_translation_check: true,
    post_check_max_retry_attempts: 3,
    post_check_repetition_threshold: 20,
    post_check_target_lang_threshold: 0.5,
  },
  detector: {
    detector: "ctd",
    detection_size: 2048,
    text_threshold: 0.5,
    det_rotate: false,
    det_auto_rotate: false,
    det_invert: false,
    det_gamma_correct: false,
    box_threshold: 0.7,
    unclip_ratio: 2.3,
  },
  colorizer: {
    colorization_size: 576,
    denoise_sigma: 30,
    colorizer: "none",
  },
  inpainter: {
    inpainter: "none",
    inpainting_size: 2048,
    inpainting_precision: "bf16",
  },
  ocr: {
    use_mocr_merge: false,
    ocr: "mocr",
    min_text_length: 0,
    ignore_bubble: 0,
    prob: null,
  },
  force_simple_sort: false,
  kernel_size: 3,
  mask_dilation_offset: 20,
};

export function createDefaultSettings(): ExtensionSettings {
  return {
    backendUrl: DEFAULT_BACKEND_URL,
    config: structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG),
    pairedOrigin: null,
    pairedAt: null,
    lastModelFingerprint: null,
  };
}

/**
 * Deterministic canonical JSON matching Python's
 * `json.dumps(data, sort_keys=True, separators=(",", ":"))`.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sortKeysDeep(item)));
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(obj).sort();
    for (const key of keys) {
      const v = obj[key];
      if (v !== undefined) {
        sorted[key] = sortKeysDeep(v);
      }
    }
    return sorted;
  }
  return value;
}

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Validates that a configuration stays strictly within the verified offline
 * Sugoi/MangaOCR/CTD envelope and rejects any uncached or remote options.
 */
export function validateOfflineSugoiConfig(
  config: OCRMangaConfig,
  inventory?: InstalledModelsInventory
): ConfigValidationResult {
  const errors: string[] = [];

  const allowedDetectors = inventory?.detectors ?? ["ctd", "none"];
  if (!allowedDetectors.includes(config.detector.detector)) {
    errors.push(
      `Detector "${config.detector.detector}" is not cached locally (allowed: ${allowedDetectors.join(", ")})`
    );
  }

  const allowedOcrs = inventory?.ocrs ?? ["mocr", "48px"];
  if (!allowedOcrs.includes(config.ocr.ocr)) {
    errors.push(
      `OCR model "${config.ocr.ocr}" is not cached locally (allowed: ${allowedOcrs.join(", ")})`
    );
  }

  if (config.translator.translator_chain || config.translator.selective_translation) {
    errors.push("Custom translator chains and selective translation are disallowed in offline Sugoi mode");
  }

  const allowedTranslators = inventory?.translators ?? ["sugoi", "none", "original"];
  if (!allowedTranslators.includes(config.translator.translator)) {
    errors.push(
      `Translator "${config.translator.translator}" is not cached locally (allowed: ${allowedTranslators.join(", ")})`
    );
  }

  if (config.translator.translator === "sugoi" && config.translator.target_lang !== "ENG") {
    errors.push(`Sugoi offline mode requires target_lang="ENG" (got "${config.translator.target_lang}")`);
  }

  const allowedInpainters = inventory?.inpainters ?? ["none", "original"];
  if (!allowedInpainters.includes(config.inpainter.inpainter)) {
    errors.push(
      `Inpainter "${config.inpainter.inpainter}" is not cached locally (allowed: ${allowedInpainters.join(", ")})`
    );
  }

  if (config.upscale.upscale_ratio !== null) {
    const hasUpscaler = Boolean(inventory?.upscalers && inventory.upscalers.length > 0);
    if (!hasUpscaler) {
      errors.push("Upscaling requires upscale_ratio=null in offline mode without cached upscaler weights");
    }
  }

  const allowedColorizers = inventory?.colorizers ?? ["none"];
  if (!allowedColorizers.includes(config.colorizer.colorizer)) {
    errors.push(
      `Colorizer "${config.colorizer.colorizer}" is not cached locally (allowed: ${allowedColorizers.join(", ")})`
    );
  }

  const serializedBytes = new TextEncoder().encode(canonicalJsonStringify(config)).byteLength;
  if (serializedBytes > MAX_CONFIG_BYTES) {
    errors.push(`Serialized config (${serializedBytes} bytes) exceeds ${MAX_CONFIG_BYTES}-byte cap`);
  }

  return { valid: errors.length === 0, errors };
}

export function normalizeAndValidateBackendUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid backend URL format");
  }
  if (parsed.protocol !== "http:") {
    throw new Error("Backend URL must use http:// on loopback");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
    throw new Error("Backend URL hostname must be loopback (127.0.0.1, localhost, or [::1])");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Backend URL must not include embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Backend URL must not contain query parameters or fragments");
  }
  const port = parsed.port || "8000";
  if (port !== "8000") {
    throw new Error("Backend URL port must be 8000 (manifest host_permissions boundary)");
  }
  return `${parsed.protocol}//${host}:${port}`;
}

export function normalizeAndValidateSugoiEndpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid external Sugoi endpoint URL format");
  }
  if (parsed.protocol !== "http:") {
    throw new Error("External Sugoi endpoint must use http:// on loopback");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
    throw new Error("External Sugoi endpoint hostname must be loopback (127.0.0.1, localhost, or [::1])");
  }
  if (parsed.username || parsed.password) {
    throw new Error("External Sugoi endpoint must not include embedded credentials");
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("External Sugoi endpoint must not include a path, query, or fragment");
  }
  const portNum = Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
    throw new Error("External Sugoi endpoint port must be between 1024 and 65535");
  }
  return `${parsed.protocol}//${host}:${portNum}`;
}
