import { MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS, MAX_UPLOAD_BYTES } from "@shared/defaults";
import { uint8ToBase64 } from "@shared/protocol";
import { ContentPortClient } from "./client";

type Selection = { sourceUrl: string } | { imageBase64: string };

export async function readSelectedImage(image: HTMLImageElement): Promise<Selection> {
  const url = image.currentSrc || image.src;
  const { naturalWidth: width, naturalHeight: height } = image;
  if (!image.complete || !width || !height || !url) {
    throw new Error("Wait for the selected image to load, then click it again.");
  }
  if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS) {
    throw new Error("Image exceeds the size limit. Pick a smaller image.");
  }
  const remote = /^https?:/i.test(url);
  if (remote && new URL(url).origin !== location.origin) {
    // The worker validates the URL and exact CDN permission before fetching.
    if (url.length > 8192) throw new Error("Image URL is too long.");
    return { sourceUrl: url };
  }
  if (!remote && !/^(blob:|data:image\/)/i.test(url)) {
    throw new Error("Unsupported image type. Pick a different image.");
  }
  // A same-origin reader may already have loaded a blob or a page requiring a session.
  // Use only the pixels the browser allows us to read. Never send cookies or credentials.
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not create image canvas.");
    ctx.drawImage(image, 0, 0);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
    if (!blob || !blob.size || blob.size > MAX_UPLOAD_BYTES) {
      throw new Error("Could not encode the selected image within 25 MB.");
    }
    return { imageBase64: uint8ToBase64(new Uint8Array(await blob.arrayBuffer())) };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export function startPicker(client = new ContentPortClient()): () => void {
  const host = document.createElement("div");
  host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;display:block";
  const root = host.attachShadow({ mode: "closed" });
  const cover = document.createElement("div");
  cover.style.cssText = "position:absolute;inset:0;cursor:crosshair;overflow:auto;text-align:center";
  const bar = document.createElement("div");
  bar.style.cssText = "position:absolute;top:12px;left:50%;transform:translateX(-50%);width:max-content;max-width:90%;display:flex;align-items:center;gap:14px;background:#12243b;color:white;padding:10px 14px;border-radius:10px;font:14px/1.4 system-ui;box-shadow:0 2px 10px #0004";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  status.style.overflowWrap = "anywhere";
  status.textContent = "OCRManga · Click one manga image to translate it locally.";
  const button = document.createElement("button");
  button.textContent = "Close (Esc)";
  button.style.cssText = "white-space:nowrap;cursor:pointer;padding:6px 10px;border:0;background:white;color:#12243b;border-radius:6px";
  bar.append(status, button);
  root.append(cover, bar);
  document.documentElement.append(host);

  let closed = false;
  let busy = false;
  let pending: string | undefined;
  function close() {
    if (closed) return;
    closed = true;
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pagehide", close);
    cover.replaceChildren();
    host.remove();
    if (pending) client.cancelTranslation(pending);
    client.dispose();
  }
  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }
  function fail(message: string) {
    if (closed) return;
    pending = undefined;
    busy = false;
    cover.style.cursor = "crosshair";
    status.textContent = message;
  }
  async function showPreview(bytes: Uint8Array, fromCache: boolean) {
    pending = undefined;
    try {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
      try {
        if (closed) return;
        const preview = document.createElement("canvas");
        preview.width = bitmap.width;
        preview.height = bitmap.height;
        preview.style.cssText = "display:block;margin:0 auto;max-width:100%;height:auto";
        const ctx = preview.getContext("2d");
        if (!ctx) throw new Error("Could not create preview.");
        ctx.drawImage(bitmap, 0, 0);
        cover.style.cssText = "position:absolute;inset:0;background:#111e;overflow:auto;overscroll-behavior:contain;padding:76px 0 20px";
        cover.append(preview);
        status.textContent = fromCache ? "OCRManga · Cached translation" : "OCRManga · Translation";
      } finally {
        bitmap.close();
      }
    } catch {
      fail("Could not display the translated PNG. Click an image to try again.");
    }
  }

  button.onclick = close;
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pagehide", close);
  cover.onclick = async (event) => {
    if (!event.isTrusted || busy || closed) return;
    event.preventDefault();
    event.stopPropagation();
    const image = document.elementsFromPoint(event.clientX, event.clientY)
      .find((element): element is HTMLImageElement => element instanceof HTMLImageElement);
    if (!image) {
      fail("No image here. Click a loaded image. Canvas and iframe readers are unsupported.");
      return;
    }
    busy = true;
    cover.style.cursor = "progress";
    status.textContent = "Preparing selected image…";
    try {
      const source = await readSelectedImage(image);
      if (closed) return;
      status.textContent = "Sending image for local translation…";
      pending = client.requestTranslation({
        pageId: "manual-image",
        ...source,
        callbacks: {
          onStatus: ({ state, progressStage }) => {
            status.textContent = "OCRManga · " + (progressStage || state);
          },
          onCompleted: ({ bytes, fromCache }) => void showPreview(bytes, fromCache),
          onError: error => fail(error.message + (error.category === "PERMISSION"
            ? " Check the site and image CDN in Open Settings → Granted Site / CDN Host Permissions."
            : "")),
        },
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : "Failed to read selected image.");
    }
  };
  return close;
}
