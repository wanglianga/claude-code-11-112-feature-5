import type { SceneDocument } from './types';

/**
 * IndexedDB 持久化。
 * 单库 puppeteer-workbench-db / 对象仓 documents（主键 docId）。
 * 所有写入为单记录事务 put，天然原子；关闭页面前已发起的事务会继续完成。
 */

const DB_NAME = 'puppet-workbench-db';
const DB_VERSION = 1;
const STORE = 'documents';
const META_STORE = 'meta';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
  storeName = STORE,
): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const request = run(transaction.objectStore(storeName));
        request.onsuccess = () => {
          // 事务完整提交后再 resolve，保证“保存时关页”场景下数据落盘
          transaction.oncomplete = () => {
            db.close();
            resolve(request.result);
          };
        };
        request.onerror = () => {
          db.close();
          reject(request.error);
        };
        transaction.onerror = () => {
          db.close();
          reject(transaction.error);
        };
      }),
  );
}

export interface SavedRecord {
  docId: string;
  name: string;
  savedAt: number;
  doc: SceneDocument;
}

export async function saveDocument(doc: SceneDocument, savedAt: number): Promise<void> {
  const record: SavedRecord = {
    docId: doc.docId,
    name: doc.name,
    savedAt,
    doc,
  };
  await tx('readwrite', (store) => store.put(record));
  await tx(
    'readwrite',
    (store) => store.put(savedAt, 'lastSavedAt'),
    META_STORE,
  );
}

export async function loadDocument(docId: string): Promise<SceneDocument | null> {
  const record = await tx<SavedRecord | undefined>(
    'readonly',
    (store) => store.get(docId),
  );
  return record?.doc ?? null;
}

export async function listDocuments(): Promise<SavedRecord[]> {
  return await tx<SavedRecord[]>('readonly', (store) => store.getAll());
}

export async function deleteDocument(docId: string): Promise<void> {
  await tx('readwrite', (store) => store.delete(docId));
}

/**
 * 关页前尽力刷新：发起事务即返回。
 * IndexedDB 规范保证页面卸载时已启动的写入事务会继续执行。
 */
export function flushBeforeUnload(doc: SceneDocument, savedAt: number): void {
  try {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const record: SavedRecord = { docId: doc.docId, name: doc.name, savedAt, doc };
      const transaction = db.transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).put(record);
      transaction.oncomplete = () => db.close();
    };
  } catch {
    // 关页路径上的失败无法交互提示，忽略；常规保存路径会暴露错误
  }
}
