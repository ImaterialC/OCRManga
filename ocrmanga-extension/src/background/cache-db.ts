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

        const scan = index.openCursor();
        const entries: Array<{ key: string; size: number }> = [];
        let total = 0;
        scan.onsuccess = () => {
          const cursor = scan.result;
          if (cursor) {
            const row = cursor.value as CachedResultRecord;
            if (row.key !== key) {
              if (!(row.bytes instanceof ArrayBuffer) || row.byteLength !== row.bytes.byteLength) {
                cursor.delete();
              } else {
                entries.push({ key: row.key, size: row.byteLength });
                total += row.byteLength;
              }
            }
            cursor.continue();
            return;
          }
          for (const candidate of entries) {
            if (total + newRecord.byteLength <= this.maxBytes) break;
            store.delete(candidate.key);
            total -= candidate.size;
          }
          store.put(newRecord);
        };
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
      const req = tx.objectStore(STORE_NAME).openCursor();
      let entryCount = 0;
      let totalBytes = 0;
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve({ entryCount, totalBytes, maxBytes: this.maxBytes });
          return;
        }
        const row = cursor.value as CachedResultRecord;
        entryCount++;
        if (row.bytes instanceof ArrayBuffer) totalBytes += row.bytes.byteLength;
        cursor.continue();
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
