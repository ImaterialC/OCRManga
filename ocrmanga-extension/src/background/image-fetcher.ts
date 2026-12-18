import {
  MAX_IMAGE_EDGE,
  MAX_IMAGE_PIXELS,
  MAX_REDIRECT_HOPS,
  MAX_UPLOAD_BYTES,
  PNG_MAGIC,
} from "@shared/defaults";
import { base64ToUint8 } from "@shared/protocol";
import type { StructuredError } from "@shared/types";
import {
  assertOriginPermitted,
  type PermissionChecker,
  TrustValidationError,
  validateSourceUrl,
} from "./trust-validator";

export class ImageAcquisitionError extends Error {
  readonly structured: StructuredError;

  constructor(structured: StructuredError) {
    super(structured.message);
    this.name = "ImageAcquisitionError";
    this.structured = structured;
  }
}

export interface AcquiredImage {
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  finalUrl?: string;
}

export interface ImageFetchDependencies {
  fetchFn?: typeof fetch;
  permissionChecker?: PermissionChecker;
  decodeBitmap?: (bytes: Uint8Array, mimeType: string) => Promise<{ width: number; height: number }>;
  timeoutMs?: number;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Inspects image magic bytes and dimensions without full pixel decoding.
 * Supports PNG, JPEG, GIF, WebP (VP8/VP8L/VP8X), and BMP.
 */
export function inspectImageHeader(
  bytes: Uint8Array
): { mimeType: string; width: number; height: number } | null {
  if (bytes.byteLength < 12) {
    return null;
  }

  // PNG
  if (
    bytes.byteLength >= 24 &&
    PNG_MAGIC.every((b, idx) => bytes[idx] === b) &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      mimeType: "image/png",
      width: view.getUint32(16, false),
      height: view.getUint32(20, false),
    };
  }

  // GIF87a / GIF89a
  if (
    bytes.byteLength >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      mimeType: "image/gif",
      width: view.getUint16(6, true),
      height: view.getUint16(8, true),
    };
  }

  // BMP
  if (bytes.byteLength >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = Math.abs(view.getInt32(18, true));
    const height = Math.abs(view.getInt32(22, true));
    return { mimeType: "image/bmp", width, height };
  }

  // WebP (RIFF....WEBP)
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunkId = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (chunkId === "VP8X" && bytes.byteLength >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { mimeType: "image/webp", width, height };
    }
    if (chunkId === "VP8 " && bytes.byteLength >= 30) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return { mimeType: "image/webp", width, height };
    }
    if (chunkId === "VP8L" && bytes.byteLength >= 25) {
      const b0 = bytes[21];
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { mimeType: "image/webp", width, height };
    }
  }

  // JPEG (SOI FF D8)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 <= bytes.byteLength) {
      if (bytes[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < bytes.byteLength && bytes[pos] === 0xff) {
        pos += 1;
      }
      if (pos >= bytes.byteLength) break;
      const marker = bytes[pos++];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (pos + 2 > bytes.byteLength) break;
      const segLen = (bytes[pos] << 8) | bytes[pos + 1];
      if (segLen < 2 || pos + segLen > bytes.byteLength) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = (bytes[pos + 3] << 8) | bytes[pos + 4];
        const width = (bytes[pos + 5] << 8) | bytes[pos + 6];
        return { mimeType: "image/jpeg", width, height };
      }
      pos += segLen;
    }
  }

  return null;
}

export async function readResponseBytesBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  const clHeader = response.headers.get("content-length");
  if (clHeader !== null) {
    const announced = Number(clHeader);
    if (Number.isFinite(announced) && announced > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore stream cancellation error
      }
      throw new ImageAcquisitionError({
        category: "INVALID_INPUT",
        message: `Image Content-Length (${announced} bytes) exceeds ${maxBytes}-byte limit`,
        retryable: false,
      });
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new ImageAcquisitionError({
        category: "INVALID_INPUT",
        message: `Image payload (${buf.byteLength} bytes) exceeds ${maxBytes}-byte limit`,
        retryable: false,
      });
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Image exceeds maximum allowed byte limit").catch(() => undefined);
        throw new ImageAcquisitionError({
          category: "INVALID_INPUT",
          message: `Streamed image bytes exceed ${maxBytes}-byte limit`,
          retryable: false,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return combined;
}

export async function validateAcquiredImageBytes(
  bytes: Uint8Array,
  deps?: Pick<ImageFetchDependencies, "decodeBitmap">
): Promise<{ mimeType: string; width: number; height: number }> {
  if (bytes.byteLength === 0) {
    throw new ImageAcquisitionError({
      category: "INVALID_INPUT",
      message: "Acquired image is empty",
      retryable: false,
    });
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new ImageAcquisitionError({
      category: "INVALID_INPUT",
      message: `Image (${bytes.byteLength} bytes) exceeds ${MAX_UPLOAD_BYTES}-byte upload limit`,
      retryable: false,
    });
  }

  const header = inspectImageHeader(bytes);
  if (!header) {
    throw new ImageAcquisitionError({
      category: "INVALID_INPUT",
      message: "Unsupported or malformed image header",
      retryable: false,
    });
  }

  if (
    header.width <= 0 ||
    header.height <= 0 ||
    header.width > MAX_IMAGE_EDGE ||
    header.height > MAX_IMAGE_EDGE ||
    header.width * header.height > MAX_IMAGE_PIXELS
  ) {
    throw new ImageAcquisitionError({
      category: "INVALID_INPUT",
      message: `Image dimensions ${header.width}x${header.height} exceed ${MAX_IMAGE_EDGE}px / ${MAX_IMAGE_PIXELS}px safety limits`,
      retryable: false,
    });
  }

  if (deps?.decodeBitmap) {
    let decoded: { width: number; height: number };
    try {
      decoded = await deps.decodeBitmap(bytes, header.mimeType);
    } catch (err) {
      throw new ImageAcquisitionError({
        category: "INVALID_INPUT",
        message: `Image decode check failed: ${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
      });
    }
    if (
      decoded.width <= 0 ||
      decoded.height <= 0 ||
      decoded.width > MAX_IMAGE_EDGE ||
      decoded.height > MAX_IMAGE_EDGE ||
      decoded.width * decoded.height > MAX_IMAGE_PIXELS
    ) {
      throw new ImageAcquisitionError({
        category: "INVALID_INPUT",
        message: `Decoded image dimensions ${decoded.width}x${decoded.height} exceed safety limits`,
        retryable: false,
      });
    }
  } else if (typeof createImageBitmap === "function") {
    try {
      const blob = new Blob([new Uint8Array(bytes)], { type: header.mimeType });
      const bitmap = await createImageBitmap(blob);
      try {
        if (
          bitmap.width <= 0 ||
          bitmap.height <= 0 ||
          bitmap.width > MAX_IMAGE_EDGE ||
          bitmap.height > MAX_IMAGE_EDGE ||
          bitmap.width * bitmap.height > MAX_IMAGE_PIXELS
        ) {
          throw new ImageAcquisitionError({
            category: "INVALID_INPUT",
            message: `Decoded image dimensions ${bitmap.width}x${bitmap.height} exceed safety limits`,
            retryable: false,
          });
        }
      } finally {
        bitmap.close();
      }
    } catch (err) {
      if (err instanceof ImageAcquisitionError) throw err;
      throw new ImageAcquisitionError({
        category: "INVALID_INPUT",
        message: `Corrupt image failed bitmap decode: ${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
      });
    }
  } else {
    throw new ImageAcquisitionError({
      category: "INVALID_INPUT", message: "Image decoder unavailable", retryable: false,
    });
  }

  return header;
}

/**
 * Fetches an image URL hop-by-hop with manual redirects, verifying SSRF safety
 * and granted host permissions before every hop, and failing closed on opaque redirects.
 */
export async function fetchValidatedImageUrl(
  rawUrl: string,
  deps: ImageFetchDependencies = {}
): Promise<AcquiredImage> {
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;

  let currentUrl = validateSourceUrl(rawUrl);
  await assertOriginPermitted(currentUrl, deps.permissionChecker);

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let response: Response;
    try {
      response = await fetchFn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ImageAcquisitionError({
        category: "REMOTE_FETCH",
        message: `Failed to fetch image from ${currentUrl.origin}: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      });
    }

    // Fail closed if browser returns an opaqueredirect whose Location cannot be verified
    if (response.type === "opaqueredirect" || response.status === 0) {
      throw new ImageAcquisitionError({
        category: "REDIRECT_BLOCKED",
        message: `Blocked unverifiable opaque redirect from ${currentUrl.origin}`,
        retryable: false,
      });
    }

    if (isRedirectStatus(response.status)) {
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new ImageAcquisitionError({
          category: "REDIRECT_BLOCKED",
          message: `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`,
          retryable: false,
        });
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new ImageAcquisitionError({
          category: "REDIRECT_BLOCKED",
          message: `Redirect HTTP ${response.status} missing Location header`,
          retryable: false,
        });
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new ImageAcquisitionError({
          category: "REDIRECT_BLOCKED",
          message: "Redirect returned malformed Location URL",
          retryable: false,
        });
      }

      currentUrl = validateSourceUrl(nextUrl.toString());
      await assertOriginPermitted(currentUrl, deps.permissionChecker);
      continue;
    }

    if (!response.ok) {
      throw new ImageAcquisitionError({
        category: "REMOTE_FETCH",
        message: `Image origin returned HTTP ${response.status}`,
        statusCode: response.status,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    const bytes = await readResponseBytesBounded(response, MAX_UPLOAD_BYTES);
    const meta = await validateAcquiredImageBytes(bytes, deps);
    return {
      bytes,
      mimeType: meta.mimeType,
      width: meta.width,
      height: meta.height,
      finalUrl: currentUrl.toString(),
    };
  }

  throw new ImageAcquisitionError({
    category: "REDIRECT_BLOCKED",
    message: "Redirect validation exhausted",
    retryable: false,
  });
}

export async function acquireImageFromRequest(
  input: { sourceUrl?: string; imageBase64?: string },
  deps: ImageFetchDependencies = {}
): Promise<AcquiredImage> {
  if (input.sourceUrl) {
    return fetchValidatedImageUrl(input.sourceUrl, deps);
  }
  if (input.imageBase64) {
    if (input.imageBase64.length > Math.floor((MAX_UPLOAD_BYTES * 4) / 3) + 64) {
      throw new ImageAcquisitionError({
        category: "INVALID_INPUT",
        message: "Base64 image payload exceeds upload limit",
        retryable: false,
      });
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToUint8(input.imageBase64);
    } catch {
      throw new ImageAcquisitionError({
        category: "INVALID_INPUT",
        message: "Malformed base64 image payload",
        retryable: false,
      });
    }
    const meta = await validateAcquiredImageBytes(bytes, deps);
    return {
      bytes,
      mimeType: meta.mimeType,
      width: meta.width,
      height: meta.height,
    };
  }
  throw new ImageAcquisitionError({
    category: "INVALID_INPUT",
    message: "Translation request must provide sourceUrl or imageBase64",
    retryable: false,
  });
}

export { TrustValidationError };
