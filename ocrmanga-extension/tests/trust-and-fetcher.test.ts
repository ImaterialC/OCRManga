import { describe, expect, it, vi } from "vitest";
import {
  fetchValidatedImageUrl,
  ImageAcquisitionError,
} from "@background/image-fetcher";
import {
  TrustValidationError,
  validatePortSender,
  validateSourceUrl,
} from "@background/trust-validator";
import { ensureTrustedStorageAccessLevel, loadApiToken, saveApiToken } from "@shared/storage";
import { PORT_NAME } from "@shared/protocol";
import { makeMinimalPng } from "./protocol-and-port.test";

describe("Trust boundary, SSRF/redirect fail-closed, and trusted storage", () => {
  it("blocks private, loopback, metadata, credentialed, and non-HTTP(S) image URLs", () => {
    const blocked = [
      "http://127.0.0.1:8000/health",
      "http://127.0.0.1:8001/is_locked",
      "http://localhost/page.png",
      "http://10.0.0.5/page.png",
      "http://172.16.0.1/page.png",
      "http://192.168.1.10/page.png",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:8000/page.png",
      "http://[::ffff:127.0.0.1]/page.png",
      "http://2130706433/page.png",
      "http://0x7f000001/page.png",
      "https://user:pass@cdn.example.com/page.png",
      "file:///C:/secret.png",
      "javascript:alert(1)",
    ];
    for (const url of blocked) {
      expect(() => validateSourceUrl(url)).toThrow(TrustValidationError);
    }

    const ok = validateSourceUrl("https://cdn.example.com/manga/001.png");
    expect(ok.origin).toBe("https://cdn.example.com");
  });

  it("fails closed on opaqueredirect, unpermitted redirect target, and private redirect target", async () => {
    const checker = {
      contains: vi.fn(async (origins: string[]) =>
        origins.includes("https://reader.example.com/*")
      ),
    };

    // 1. Opaque redirect -> REDIRECT_BLOCKED
    const opaqueFetch = vi.fn(async () => ({
      type: "opaqueredirect",
      status: 0,
      headers: new Headers(),
    })) as unknown as typeof fetch;

    await expect(
      fetchValidatedImageUrl("https://reader.example.com/1.png", {
        fetchFn: opaqueFetch,
        permissionChecker: checker,
      })
    ).rejects.toMatchObject({
      structured: { category: "REDIRECT_BLOCKED" },
    });
    expect(opaqueFetch).toHaveBeenCalledWith(
      "https://reader.example.com/1.png",
      expect.objectContaining({ redirect: "manual", credentials: "omit" })
    );

    // 2. Redirect to unpermitted CDN -> PERMISSION
    const unpermittedRedirectFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://unapproved-cdn.example.org/img.png" },
      })
    ) as unknown as typeof fetch;

    await expect(
      fetchValidatedImageUrl("https://reader.example.com/1.png", {
        fetchFn: unpermittedRedirectFetch,
        permissionChecker: checker,
      })
    ).rejects.toMatchObject({
      structured: { category: "PERMISSION" },
    });

    // 3. Redirect to loopback SSRF target -> PERMISSION
    const ssrfRedirectFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1:8001/is_locked" },
      })
    ) as unknown as typeof fetch;

    await expect(
      fetchValidatedImageUrl("https://reader.example.com/1.png", {
        fetchFn: ssrfRedirectFetch,
        permissionChecker: checker,
      })
    ).rejects.toMatchObject({
      structured: { category: "PERMISSION" },
    });
  });

  it("follows permitted redirects hop-by-hop and validates acquired PNG bytes", async () => {
    const png = makeMinimalPng(20, 30);
    const checker = {
      contains: vi.fn(async (origins: string[]) =>
        origins.some(
          (o) => o === "https://reader.example.com/*" || o === "https://cdn.example.com/*"
        )
      ),
    };

    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://cdn.example.com/p1.png" },
        })
      )
      .mockResolvedValueOnce(
        new Response(png, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        })
      ) as unknown as typeof fetch;

    const acquired = await fetchValidatedImageUrl("https://reader.example.com/p1.png", {
      fetchFn,
      permissionChecker: checker,
      decodeBitmap: async () => ({ width: 20, height: 30 }),
    });
    expect(acquired.finalUrl).toBe("https://cdn.example.com/p1.png");
    expect(acquired.bytes).toEqual(png);
    expect(acquired.width).toBe(20);
    expect(acquired.height).toBe(30);
  });

  it("rejects oversized Content-Length before downloading", async () => {
    const checker = { contains: vi.fn(async () => true) };
    const fetchFn = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3]).buffer, {
        status: 200,
        headers: { "Content-Length": String(30 * 1024 * 1024) },
      })
    ) as unknown as typeof fetch;

    await expect(
      fetchValidatedImageUrl("https://cdn.example.com/huge.png", {
        fetchFn,
        permissionChecker: checker,
      })
    ).rejects.toBeInstanceOf(ImageAcquisitionError);
  });

  it("enforces TRUSTED_CONTEXTS before reading/writing API token and rejects untrusted Port senders", async () => {
    const calls: string[] = [];
    const localData: Record<string, unknown> = {};
    const origChrome = globalThis.chrome;
    const origWindow = globalThis.window;

    // Simulate service worker context (window === undefined)
    // @ts-expect-error test harness override
    globalThis.window = undefined;
    globalThis.chrome = {
      runtime: { id: "a".repeat(32) },
      storage: {
        local: {
          setAccessLevel: vi.fn(async (opts: { accessLevel: string }) => {
            calls.push(`local.setAccessLevel:${opts.accessLevel}`);
          }),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            calls.push("local.set");
            Object.assign(localData, obj);
          }),
          get: vi.fn(async (key: string) => {
            calls.push("local.get");
            return { [key]: localData[key] };
          }),
        },
        session: {
          setAccessLevel: vi.fn(async (opts: { accessLevel: string }) => {
            calls.push(`session.setAccessLevel:${opts.accessLevel}`);
          }),
        },
      },
    } as unknown as typeof chrome;

    try {
      await ensureTrustedStorageAccessLevel();
      await saveApiToken("secret-token-xyz");
      const loaded = await loadApiToken();
      expect(loaded).toBe("secret-token-xyz");
      expect(calls[0]).toBe("local.setAccessLevel:TRUSTED_CONTEXTS");
      expect(calls.indexOf("local.setAccessLevel:TRUSTED_CONTEXTS")).toBeLessThan(
        calls.indexOf("local.set")
      );

      // Foreign extension Port rejected
      await expect(
        validatePortSender({
          name: PORT_NAME,
          sender: { id: "b".repeat(32), url: "https://example.com/1" },
        } as chrome.runtime.Port)
      ).rejects.toThrow(TrustValidationError);

      // Unpermitted tab Port rejected
      await expect(
        validatePortSender(
          {
            name: PORT_NAME,
            sender: {
              id: "a".repeat(32),
              tab: { id: 1 },
              frameId: 0,
              url: "https://unpermitted.example.com/ch1",
            },
          } as chrome.runtime.Port,
          { contains: async () => false }
        )
      ).rejects.toThrow(TrustValidationError);
    } finally {
      globalThis.chrome = origChrome;
      globalThis.window = origWindow;
    }
  });
});
