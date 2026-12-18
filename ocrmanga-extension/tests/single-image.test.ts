// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ContentPortClient } from "../src/content/client";
import { readSelectedImage, startPicker } from "../src/content/single-image";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function loaded(url: string, width = 1024, height = 768) {
  const image = document.createElement("img");
  image.src = "https://old.example.com/loading.png";
  Object.defineProperties(image, {
    currentSrc: { value: url }, complete: { value: true },
    naturalWidth: { value: width }, naturalHeight: { value: height },
  });
  return image;
}

it("uses the displayed CDN URL, not an old lazy-loading placeholder", async () => {
  const url = "https://cdn.example.org/chapter/003.webp";
  await expect(readSelectedImage(loaded(url))).resolves.toEqual({ sourceUrl: url });
});

it("rejects missing, oversized or unsupported sources before transfer", async () => {
  await expect(readSelectedImage(loaded("blob:reader", 0))).rejects.toThrow("load");
  await expect(readSelectedImage(loaded("blob:reader", 10000, 8000))).rejects.toThrow("size limit");
  await expect(readSelectedImage(loaded("file:///local.png"))).rejects.toThrow("Unsupported");
});

it("captures same-origin and blob pixels as a bounded PNG", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback =>
    callback({ size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } as Blob));
  for (const url of [location.origin + "/p.png", "blob:" + location.origin + "/p"]) {
    const image = loaded(url);
    await expect(readSelectedImage(image)).resolves.toEqual({ imageBase64: "AQID" });
    expect(drawImage).toHaveBeenCalledWith(image, 0, 0);
  }
});

it("does not connect on injection or script-generated clicks, and dismisses on Escape", () => {
  const attach = vi.spyOn(Element.prototype, "attachShadow");
  const connect = vi.fn();
  const close = startPicker(new ContentPortClient(connect));
  const root = attach.mock.results[0].value as ShadowRoot;
  expect(root.mode).toBe("closed");
  (root.firstElementChild as HTMLElement).click();
  expect(connect).not.toHaveBeenCalled();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(root.host.isConnected).toBe(false);
  close();
});

it("completes a rejected Port once without endless permission retries", () => {
  const onError = vi.fn();
  let send!: (message: unknown) => void;
  let disconnect!: () => void;
  const client = new ContentPortClient(() => ({
    onMessage: { addListener: (fn: typeof send) => { send = fn; } },
    onDisconnect: { addListener: (fn: typeof disconnect) => { disconnect = fn; } },
    postMessage: vi.fn(),
  } as unknown as chrome.runtime.Port));
  client.requestTranslation({ pageId: "p", callbacks: { onError } });
  const denied = { type: "job_error", pageId: "", requestId: "", epoch: -1,
    error: { category: "PERMISSION", message: "Permission revoked", retryable: false } };
  const timer = vi.spyOn(globalThis, "setTimeout");
  send(denied);
  send(denied);
  disconnect();
  expect(onError).toHaveBeenCalledExactlyOnceWith(denied.error);
  expect(timer).not.toHaveBeenCalled();
  client.dispose();
});

it("selects one image, ignores additional clicks, shows the returned PNG, and closes", async () => {
  const image = loaded("https://cdn.example.org/p.webp");
  const attach = vi.spyOn(Element.prototype, "attachShadow");
  const client = new ContentPortClient();
  const submit = vi.spyOn(client, "requestTranslation").mockReturnValue("request-id");
  const dispose = vi.spyOn(client, "dispose");
  const cancel = vi.spyOn(client, "cancelTranslation");
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  const bitmap = { width: 300, height: 420, close: vi.fn() };
  vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap));
  const restore = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [image] });
  const close = startPicker(client);
  try {
    const root = attach.mock.results[0].value as ShadowRoot;
    const cover = root.firstElementChild as HTMLElement;
    const click = { isTrusted: true, clientX: 150, clientY: 30,
      preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as PointerEvent;
    await cover.onclick!.call(cover, click);
    await cover.onclick!.call(cover, click);
    expect(submit).toHaveBeenCalledTimes(1);
    const request = submit.mock.calls[0][0];
    expect(request.sourceUrl).toBe(image.currentSrc);
    request.callbacks.onCompleted?.({ bytes: new Uint8Array([1]), fromCache: false, jobId: "job" });
    await vi.waitFor(() => expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0));
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(cover.querySelector("canvas")?.height).toBe(420);
    root.querySelector("button")!.click();
    expect(root.host.isConnected).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  } finally {
    close();
    if (restore) Object.defineProperty(document, "elementsFromPoint", restore);
    else Reflect.deleteProperty(document, "elementsFromPoint");
  }
});
