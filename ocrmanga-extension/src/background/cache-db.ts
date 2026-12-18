import { INDEXEDDB_MAX_BYTES, PORT_RESULT_MAX_BYTES } from "@shared/defaults";
import { isValidIdempotencyKey } from "@shared/hash";
import { type ImageDecodeValidator, validateTranslatedPng } from "@shared/protocol";

const DB_NAME = "ocrmanga_cache_v1";
const DB_VERSION = 1;
const STORE_NAME = "results";
const LRU_INDEX = "by_lastAccessedAt";

export interface CachedResultRecord {
  key: string;
  bytes: ArrayBuffer;
  byteLength: number;
  mimeType: "image/png";
  modelFingerprint: string;
  configHash: string;
  createdAt: number;
  lastAccessedAt: number;
}

export interface CacheStats {
  entryCount: number;
  totalBytes: number;
  maxBytes: number;
}

export class ResultCacheDB {
  private readonly idbFactory: IDBFactory;
  private readonly maxBytes: number;
  private readonly decodeValidator?: ImageDecodeValidator;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(opts?: {
    idbFactory?: IDBFactory;
    maxBytes?: number;
    decodeValidator?: ImageDecodeValidator;
  }) {
    const factory = opts?.idbFactory ?? globalThis.indexedDB;
    if (!factory) {
      throw new Error("IndexedDB is unavailable in this environment");
    }
    this.idbFactory = factory;
    this.maxBytes = opts?.maxBytes ?? INDEXEDDB_MAX_BYTES;
    this.decodeValidator = opts?.decodeValidator;
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) {
      return this.dbPromise;
    }
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = this.idbFactory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex(LRU_INDEX, "lastAccessedAt", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error("Failed to open IndexedDB cache"));
      };
    });
    return this.dbPromise;
  }

  async get(key: string): Promise<Uint8Array | null> {
    if (!isValidIdempotencyKey(key)) {
      return null;
    }
    const db = await this.openDb();
    const record = await new Promise<CachedResultRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const rec = req.result as CachedResultRecord | undefined;
        if (rec && rec.bytes instanceof ArrayBuffer) {
          rec.lastAccessedAt = Date.now();
          store.put(rec);
        }
        resolve(rec);
      };
      req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
    });

    if (!record || !(record.bytes instanceof ArrayBuffer)) {
      return null;
    }
    const bytes = new Uint8Array(record.bytes);
    if (bytes.byteLength !== record.byteLength || bytes.byteLength > PORT_RESULT_MAX_BYTES) {
      await this.delete(key).catch(() => undefined);
      return null;
    }

    try {
      await validateTranslatedPng(bytes, this.decodeValidator);
    } catch {
      await this.delete(key).catch(() => undefined);
      return null;
    }

    return bytes;
  }

  async put(
    key: string,
    bytes: Uint8Array,
    meta: { modelFingerprint: string; configHash: string }
  ): Promise<boolean> {
    if (!isValidIdempotencyKey(key)) {
      throw new Error("Invalid cache key");
    }
    if (bytes.byteLength === 0 || bytes.byteLength > this.maxBytes || bytes.byteLength > PORT_RESULT_MAX_BYTES) {
      return false;
    }

    await validateTranslatedPng(bytes, this.decodeValidator);

    const db = await this.openDb();
    const now = Date.now();
    const copied = bytes.slice().buffer;
    const newRecord: CachedResultRecord = {
      key,
      bytes: copied,
      byteLength: bytes.byteLength,
      mimeType: "image/png",
      modelFingerprint: meta.modelFingerprint,
      configHash: meta.configHash,
      createdAt: now,
      lastAccessedAt: now,
    };

    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const index = store.index(LRU_INDEX);

        const allReq = index.getAll();
        allReq.onsuccess = () => {
          const entries = (allReq.result as CachedResultRecord[]).filter(
            (e) => e && typeof e.byteLength === "number" && e.key !== key
          );
          let totalBytes = entries.reduce((sum, e) => sum + e.byteLength, 0);

          // Evict oldest LRU entries until new entry fits within maxBytes
          for (const candidate of entries) {
            if (totalBytes + newRecord.byteLength <= this.maxBytes) {
              break;
            }
            store.delete(candidate.key);
            totalBytes -= candidate.byteLength;
          }

          store.put(newRecord);
        };
        allReq.onerror = () => reject(allReq.error ?? new Error("IndexedDB LRU scan failed"));

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write transaction aborted"));
      });
      return true;
    } catch {
      // Handle QuotaExceededError or transient transaction abort gracefully
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    if (!isValidIdempotencyKey(key)) return;
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
    });
  }

  async getStats(): Promise<CacheStats> {
    const db = await this.openDb();
    return new Promise<CacheStats>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = req.result as CachedResultRecord[];
        let totalBytes = 0;
        for (const row of rows) {
          if (typeof row?.byteLength === "number") {
            totalBytes += row.byteLength;
          }
        }
        resolve({
          entryCount: rows.length,
          totalBytes,
          maxBytes: this.maxBytes,
        });
      };
      req.onerror = () => reject(req.error ?? new Error("IndexedDB stats read failed"));
    });
  }

  async clear(): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB clear failed"));
    });
  }

  close(): void {
    if (this.dbPromise) {
      void this.dbPromise.then((db) => db.close()).catch(() => undefined);
      this.dbPromise = null;
    }
  }
}
