import { canonicalJsonStringify } from "./defaults";
import type { OCRMangaConfig } from "./types";

const HEX_64_RE = /^[0-9a-f]{64}$/;

export function isValidIdempotencyKey(key: string | null | undefined): key is string {
  return typeof key === "string" && HEX_64_RE.test(key);
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = new Uint8Array(data).buffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return toHex(new Uint8Array(digest));
}

export async function computeConfigHash(config: OCRMangaConfig): Promise<string> {
  const canonical = new TextEncoder().encode(canonicalJsonStringify(config));
  return sha256Hex(canonical);
}

/**
 * Deterministic 64-char lowercase SHA-256 idempotency and cache key:
 *   SHA-256(imageBytes || 0x00 || utf8(canonicalConfig) || 0x00 || utf8(modelFingerprint) || 0x00 || utf8(endpointKind))
 */
export async function computeIdempotencyKey(
  imageBytes: Uint8Array,
  config: OCRMangaConfig,
  modelFingerprint: string,
  endpointKind: "image" = "image"
): Promise<string> {
  const enc = new TextEncoder();
  const cfgBytes = enc.encode(canonicalJsonStringify(config));
  const fpBytes = enc.encode(modelFingerprint);
  const kindBytes = enc.encode(endpointKind);

  const combined = new Uint8Array(
    imageBytes.byteLength + 1 + cfgBytes.byteLength + 1 + fpBytes.byteLength + 1 + kindBytes.byteLength
  );
  let offset = 0;
  combined.set(imageBytes, offset);
  offset += imageBytes.byteLength;
  combined[offset++] = 0;
  combined.set(cfgBytes, offset);
  offset += cfgBytes.byteLength;
  combined[offset++] = 0;
  combined.set(fpBytes, offset);
  offset += fpBytes.byteLength;
  combined[offset++] = 0;
  combined.set(kindBytes, offset);

  return sha256Hex(combined);
}
