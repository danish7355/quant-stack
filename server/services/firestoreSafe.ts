import fs from 'fs';
import path from 'path';
import { db } from '../firebase.js';
import { 
  collection,
  doc, 
  getDoc, 
  setDoc, 
  updateDoc, 
  deleteDoc, 
  getDocs, 
  Query, 
  DocumentReference, 
  SetOptions, 
  UpdateData 
} from 'firebase/firestore';

const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) {}
}

// Track quota exhaustion state with disk persistence to survive server restarts
const QUOTA_STATE_FILE = path.join(DATA_DIR, 'quota_state.json');
let quotaExhaustedUntil: number = 0;
let hasLoggedQuotaNotice: boolean = false;

try {
  if (fs.existsSync(QUOTA_STATE_FILE)) {
    const raw = JSON.parse(fs.readFileSync(QUOTA_STATE_FILE, 'utf8'));
    if (raw && typeof raw.quotaExhaustedUntil === 'number' && raw.quotaExhaustedUntil > Date.now()) {
      quotaExhaustedUntil = raw.quotaExhaustedUntil;
      console.log(`[Firestore] Loaded persisted quota exhaustion state: active for next ${Math.round((quotaExhaustedUntil - Date.now()) / 60000)} minutes.`);
    }
  }
} catch (e) {}

export function isQuotaExhausted(): boolean {
  return Date.now() < quotaExhaustedUntil;
}

export function isQuotaError(error: any): boolean {
  if (!error) return false;
  const msg = String(error?.message || error?.code || error);
  return (
    msg.includes('resource-exhausted') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('Quota limit exceeded') ||
    error?.code === 'resource-exhausted'
  );
}

export function markQuotaExhausted(cooldownMs: number = 30 * 60 * 1000) {
  quotaExhaustedUntil = Math.max(quotaExhaustedUntil, Date.now() + cooldownMs);
  try {
    fs.writeFileSync(QUOTA_STATE_FILE, JSON.stringify({ quotaExhaustedUntil }), 'utf8');
  } catch (e) {}

  if (!hasLoggedQuotaNotice) {
    hasLoggedQuotaNotice = true;
    console.warn(
      `⚠️ [Firestore] Free daily write quota reached (RESOURCE_EXHAUSTED). Switching automatically to local offline-first storage (data/) for the next ${Math.round(cooldownMs / 60000)} minutes.`
    );
    // Reset notice log flag after cooldown
    setTimeout(() => {
      hasLoggedQuotaNotice = false;
    }, cooldownMs);
  }
}

// --- Local File Storage Helpers ---

export function readLocalJson<T>(filename: string, defaultValue: T): T {
  const filePath = path.join(DATA_DIR, filename);
  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(content) as T;
    }
  } catch (e) {
    console.warn(`[LocalStore] Failed to read ${filename}:`, e);
  }
  return defaultValue;
}

export function writeLocalJson<T>(filename: string, data: T): boolean {
  const filePath = path.join(DATA_DIR, filename);
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error(`[LocalStore] Failed to write ${filename}:`, e);
    return false;
  }
}

export function appendLocalJsonl<T>(filename: string, item: T): boolean {
  const filePath = path.join(DATA_DIR, filename);
  try {
    fs.appendFileSync(filePath, JSON.stringify(item) + '\n', 'utf8');
    return true;
  } catch (e) {
    console.error(`[LocalStore] Failed to append ${filename}:`, e);
    return false;
  }
}

export function getRecentTradeLogsFromDisk(limitCount?: number): any[] {
  const filePath = path.join(DATA_DIR, 'trade_logs.jsonl');
  if (!fs.existsSync(filePath)) return [];
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    const maxItems = (limitCount !== undefined && Number.isFinite(limitCount) && limitCount > 0)
      ? limitCount
      : Number.POSITIVE_INFINITY;
    const parsed: any[] = [];
    const seenIds = new Set<string>();
    for (let i = lines.length - 1; i >= 0 && parsed.length < maxItems; i--) {
      try {
        const item = JSON.parse(lines[i]);
        if (!item.id) {
          item.id = `disk-log-${item.symbol || 'COIN'}-${item.timestamp || item.time_close || i}-${i}`;
        }
        if (seenIds.has(item.id)) {
          continue; // Skip duplicate ID, preserving the most recent record
        }
        seenIds.add(item.id);
        parsed.push(item);
      } catch (e) {}
    }
    return parsed;
  } catch (e) {
    return [];
  }
}

/**
 * Loads ALL trade logs across Firestore and local disk without any row cap,
 * ensuring cumulative Realized P&L and trade history never truncate as logs grow.
 */
export async function loadAllTradeLogsFromStore(): Promise<any[]> {
  let fsLogs: any[] = [];
  if (!isQuotaExhausted()) {
    try {
      const snap = await safeGetDocs(collection(db, 'trade_logs'));
      if (snap.success && snap.docs) {
        fsLogs = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
      }
    } catch (e) {
      console.warn('[Firestore] Notice loading complete trade_logs collection, using disk fallback:', e);
    }
  }
  const diskLogs = getRecentTradeLogsFromDisk();
  return [...fsLogs, ...diskLogs];
}

// --- Safe Firestore Operations with Failsafe Timeout ---

function withTimeout<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('Firestore operation timed out after ' + ms + 'ms')), ms))
  ]);
}

export async function syncTradeLogsWithFirestore(): Promise<any[]> {
  const filePath = path.join(DATA_DIR, 'trade_logs.jsonl');
  const diskMap = new Map<string, any>();

  // 1. Read existing disk logs
  if (fs.existsSync(filePath)) {
    try {
      const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          const id = item.id || `${item.symbol}-${item.time_close || item.timestamp}`;
          diskMap.set(id, item);
        } catch (e) {}
      }
    } catch (e) {}
  }

  // 2. Read existing Firestore logs
  const firestoreMap = new Map<string, any>();
  if (!isQuotaExhausted()) {
    try {
      const snap = await safeGetDocs(collection(db, 'trade_logs'));
      if (snap.success && snap.docs) {
        for (const d of snap.docs) {
          const data = d.data();
          firestoreMap.set(d.id, { id: d.id, ...data });
        }
      }
    } catch (e) {
      console.warn('[Firestore] Error reading trade_logs collection on sync:', e);
    }
  }

  // 3. Bidirectional merge
  const combinedMap = new Map<string, any>();
  for (const [id, item] of diskMap.entries()) combinedMap.set(id, item);
  for (const [id, item] of firestoreMap.entries()) {
    if (!combinedMap.has(id)) {
      combinedMap.set(id, item);
    } else {
      combinedMap.set(id, { ...combinedMap.get(id), ...item });
    }
  }

  // 4. Backfill any missing to Firestore
  if (!isQuotaExhausted()) {
    for (const [id, item] of combinedMap.entries()) {
      if (!firestoreMap.has(id)) {
        try {
          await safeSetDoc(doc(db, 'trade_logs', id), item, { merge: true });
        } catch (e) {}
      }
    }
  }

  // 5. Rewrite disk file with complete deduplicated dataset
  try {
    const sorted = Array.from(combinedMap.values()).sort(
      (a, b) => new Date(a.time_close || a.timestamp || 0).getTime() - new Date(b.time_close || b.timestamp || 0).getTime()
    );
    const content = sorted.map(item => JSON.stringify(item)).join('\n') + (sorted.length > 0 ? '\n' : '');
    fs.writeFileSync(filePath, content, 'utf8');
  } catch (e) {}

  return Array.from(combinedMap.values());
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]') {
    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      if (v !== undefined) {
        clean[k] = stripUndefinedDeep(v);
      }
    }
    return clean as T;
  }
  return value;
}

export async function safeSetDoc<T extends Record<string, any>>(
  ref: DocumentReference,
  data: T,
  options?: SetOptions
): Promise<{ success: boolean; isQuotaExhausted: boolean }> {
  if (isQuotaExhausted()) {
    return { success: false, isQuotaExhausted: true };
  }

  try {
    const cleanData = stripUndefinedDeep(data);
    if (options) {
      await withTimeout(setDoc(ref, cleanData, options), 8000);
    } else {
      await withTimeout(setDoc(ref, cleanData), 8000);
    }
    return { success: true, isQuotaExhausted: false };
  } catch (error: any) {
    if (isQuotaError(error)) {
      markQuotaExhausted();
      return { success: false, isQuotaExhausted: true };
    }
    console.warn(`[Firestore] Safe setDoc notice for ${ref.path}:`, error?.message || error);
    return { success: false, isQuotaExhausted: false };
  }
}

export async function safeUpdateDoc(
  ref: DocumentReference,
  data: UpdateData<any>
): Promise<{ success: boolean; isQuotaExhausted: boolean }> {
  if (isQuotaExhausted()) {
    return { success: false, isQuotaExhausted: true };
  }

  try {
    const cleanData = stripUndefinedDeep(data);
    await withTimeout(updateDoc(ref, cleanData), 8000);
    return { success: true, isQuotaExhausted: false };
  } catch (error: any) {
    if (isQuotaError(error)) {
      markQuotaExhausted();
      return { success: false, isQuotaExhausted: true };
    }
    console.warn(`[Firestore] Safe updateDoc notice for ${ref.path}:`, error?.message || error);
    return { success: false, isQuotaExhausted: false };
  }
}

export async function safeDeleteDoc(
  ref: DocumentReference
): Promise<{ success: boolean; isQuotaExhausted: boolean }> {
  if (isQuotaExhausted()) {
    return { success: false, isQuotaExhausted: true };
  }

  try {
    await withTimeout(deleteDoc(ref), 8000);
    return { success: true, isQuotaExhausted: false };
  } catch (error: any) {
    if (isQuotaError(error)) {
      markQuotaExhausted();
      return { success: false, isQuotaExhausted: true };
    }
    console.warn(`[Firestore] Safe deleteDoc notice for ${ref.path}:`, error?.message || error);
    return { success: false, isQuotaExhausted: false };
  }
}

export async function safeGetDoc(ref: DocumentReference) {
  try {
    const snap: any = await withTimeout(getDoc(ref), 8000);
    return { success: true, exists: snap.exists(), data: snap.exists() ? snap.data() : null };
  } catch (error: any) {
    if (isQuotaError(error)) {
      markQuotaExhausted();
    }
    return { success: false, exists: false, data: null, error };
  }
}

export async function safeGetDocs(q: Query) {
  try {
    const snap: any = await withTimeout(getDocs(q), 10000);
    return { success: true, docs: snap.docs };
  } catch (error: any) {
    if (isQuotaError(error)) {
      markQuotaExhausted();
    }
    return { success: false, docs: [], error };
  }
}
