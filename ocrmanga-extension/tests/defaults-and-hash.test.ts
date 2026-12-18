import { describe, expect, it } from "vitest";
import {
  CANONICAL_OFFLINE_SUGOI_CONFIG,
  canonicalJsonStringify,
  normalizeAndValidateBackendUrl,
  validateOfflineSugoiConfig,
} from "@shared/defaults";
import { computeIdempotencyKey, isValidIdempotencyKey } from "@shared/hash";

describe("Canonical offline Sugoi defaults and idempotency hashing", () => {
  it("serializes CANONICAL_OFFLINE_SUGOI_CONFIG deterministically with sorted keys and no whitespace", () => {
    const serialized = canonicalJsonStringify(CANONICAL_OFFLINE_SUGOI_CONFIG);
    // Matches verified Python `canonical_config_json(Config.model_validate(...))` length (1231 bytes)
    expect(serialized.length).toBe(1231);
    expect(serialized).not.toMatch(/:\s|,\s/);
    expect(serialized).toContain('"translator":{"enable_post_translation_check":true');
    expect(serialized).toContain('"upscale":{"revert_upscaling":false,"upscale_ratio":null,"upscaler":"esrgan"}');
  });

  it("validates offline Sugoi preset and rejects uncached or remote models", () => {
    expect(validateOfflineSugoiConfig(CANONICAL_OFFLINE_SUGOI_CONFIG)).toEqual({
      valid: true,
      errors: [],
    });

    const badInpainter = structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG);
    badInpainter.inpainter.inpainter = "lama_large";
    expect(validateOfflineSugoiConfig(badInpainter).valid).toBe(false);

    const badUpscale = structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG);
    badUpscale.upscale.upscale_ratio = 2;
    expect(validateOfflineSugoiConfig(badUpscale).valid).toBe(false);

    const badLang = structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG);
    badLang.translator.target_lang = "JPN";
    expect(validateOfflineSugoiConfig(badLang).valid).toBe(false);

    const badChain = structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG);
    badChain.translator.translator_chain = "sugoi:ENG";
    expect(validateOfflineSugoiConfig(badChain).valid).toBe(false);
  });

  it("enforces loopback-only port 8000 backend URLs", () => {
    expect(normalizeAndValidateBackendUrl("http://127.0.0.1:8000/")).toBe("http://127.0.0.1:8000");
    expect(normalizeAndValidateBackendUrl("http://localhost:8000")).toBe("http://localhost:8000");
    expect(() => normalizeAndValidateBackendUrl("https://127.0.0.1:8000")).toThrow();
    expect(() => normalizeAndValidateBackendUrl("http://evil.example:8000")).toThrow();
    expect(() => normalizeAndValidateBackendUrl("http://127.0.0.1:8001")).toThrow();
    expect(() => normalizeAndValidateBackendUrl("http://127.0.0.1:8000/?token=abc")).toThrow();
  });

  it("computes deterministic 64-char SHA-256 idempotency keys sensitive to bytes, config, and model fingerprint", async () => {
    const imgA = new Uint8Array([1, 2, 3, 4]);
    const imgB = new Uint8Array([1, 2, 3, 5]);
    const key1 = await computeIdempotencyKey(imgA, CANONICAL_OFFLINE_SUGOI_CONFIG, "fp-1");
    const key2 = await computeIdempotencyKey(imgA, CANONICAL_OFFLINE_SUGOI_CONFIG, "fp-1");
    const keyDiffImg = await computeIdempotencyKey(imgB, CANONICAL_OFFLINE_SUGOI_CONFIG, "fp-1");
    const keyDiffFp = await computeIdempotencyKey(imgA, CANONICAL_OFFLINE_SUGOI_CONFIG, "fp-2");

    const altCfg = structuredClone(CANONICAL_OFFLINE_SUGOI_CONFIG);
    altCfg.render.rtl = false;
    const keyDiffCfg = await computeIdempotencyKey(imgA, altCfg, "fp-1");

    expect(isValidIdempotencyKey(key1)).toBe(true);
    expect(key1).toBe(key2);
    expect(keyDiffImg).not.toBe(key1);
    expect(keyDiffFp).not.toBe(key1);
    expect(keyDiffCfg).not.toBe(key1);
  });
});
