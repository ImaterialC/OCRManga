import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { ResultCacheDB } from "@background/cache-db";
import { makeMinimalPng } from "./protocol-and-port.test";

describe("IndexedDB bounded LRU result cache", () => {
  it("evicts least-recently-used entries when totalBytes exceeds maxBytes", async () => {
    const png = makeMinimalPng(10, 10); // 69 bytes
    const cache = new ResultCacheDB({
      idbFactory: new IDBFactory(),
      maxBytes: png.byteLength * 2 + 10, // Fits 2 entries, evicts on 3rd
      decodeValidator: async () => ({ width: 10, height: 10 }),
    });

    const key1 = "1".repeat(64);
    const key2 = "2".repeat(64);
    const key3 = "3".repeat(64);

    await cache.put(key1, png, { modelFingerprint: "fp", configHash: "ch" });
    await new Promise((r) => setTimeout(r, 5));
    await cache.put(key2, png, { modelFingerprint: "fp", configHash: "ch" });
    await new Promise((r) => setTimeout(r, 5));

    // Touch key1 so key2 becomes the LRU entry
    const hit1 = await cache.get(key1);
    expect(hit1).toEqual(png);
    await new Promise((r) => setTimeout(r, 5));

    await cache.put(key3, png, { modelFingerprint: "fp", configHash: "ch" });

    const stats = await cache.getStats();
    expect(stats.entryCount).toBe(2);
    expect(await cache.get(key2)).toBeNull();
    expect(await cache.get(key1)).toEqual(png);
    expect(await cache.get(key3)).toEqual(png);
    cache.close();
  });

  it("rejects non-PNG records on write and clears cache cleanly", async () => {
    const cache = new ResultCacheDB({
      idbFactory: new IDBFactory(),
      maxBytes: 1024 * 1024,
      decodeValidator: async () => ({ width: 10, height: 10 }),
    });

    await expect(
      cache.put("a".repeat(64), new TextEncoder().encode("corrupt"), {
        modelFingerprint: "fp",
        configHash: "ch",
      })
    ).rejects.toThrow();

    await cache.put("b".repeat(64), makeMinimalPng(10, 10), {
      modelFingerprint: "fp",
      configHash: "ch",
    });
    expect((await cache.getStats()).entryCount).toBe(1);
    await cache.clear();
    expect((await cache.getStats()).entryCount).toBe(0);
    cache.close();
  });
});
