// Background sync: pushes the outbox and pulls what changed, whenever there's a connection.
// Runs shortly after each local change, when the device comes back online or the app comes to the
// front, and every 30 seconds.

import type { Row } from '../core/types.ts';
import { store } from './store.ts';

const MAX_PUSH = 2000;

/** lastError values that just mean "no connection right now". */
export const OFFLINE = 'Offline';
export const UNREACHABLE = "Can't reach the server";

interface SyncReply {
  epoch?: string;
  cursor: number;
  more: boolean;
  rows: Row[];
  rejected: { id: string; table: string; reason: string }[];
}

let running = false;
let again = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let syncing = false;
const listeners = new Set<() => void>();

export const isSyncing = () => syncing;
export function onSyncState(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function setSyncing(v: boolean) {
  syncing = v;
  for (const fn of listeners) fn();
}

/** Sync soon (coalesces bursts of changes). */
export function scheduleSync(delay = 600): void {
  clearTimeout(timer);
  timer = setTimeout(() => void syncNow(), delay);
}

export async function syncNow(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  if (!store.meta.token) return;
  if (!navigator.onLine) {
    await store.setMeta({ lastError: OFFLINE });
    return;
  }
  running = true;
  setSyncing(true);
  try {
    do {
      again = false;
      await round();
    } while (again);
    await store.setMeta({ lastSync: Date.now(), lastError: null });
  } catch (e) {
    // fetch throws a TypeError when the server can't be reached at all.
    await store.setMeta({ lastError: e instanceof TypeError ? UNREACHABLE : (e as Error).message });
  } finally {
    running = false;
    setSyncing(false);
  }
}

async function round(): Promise<void> {
  for (;;) {
    const changes = [...store.outbox.values()].slice(0, MAX_PUSH);
    const res = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${store.meta.token}` },
      body: JSON.stringify({ since: store.meta.cursor, epoch: store.meta.epoch, changes }),
    });
    if (res.status === 401) throw new Error('This device is no longer paired. Pair it again in Settings.');
    if (!res.ok) throw new Error(`Server answered ${res.status}`);
    const reply = (await res.json()) as SyncReply;
    await store.applyRemote(reply.rows);
    if (reply.epoch && store.meta.epoch && reply.epoch !== store.meta.epoch) {
      console.warn("the server's data was put back from a backup; sending everything again");
      await store.sendAllAgain(reply.epoch);
      continue;
    }
    await store.ackPushed(changes);
    const patch: Parameters<typeof store.setMeta>[0] = { cursor: reply.cursor, epoch: reply.epoch ?? store.meta.epoch };
    if (reply.rejected.length) {
      patch.rejected = store.meta.rejected + reply.rejected.length;
      patch.rejectedReason = reply.rejected[reply.rejected.length - 1].reason;
      console.warn('server refused changes', reply.rejected);
    }
    await store.setMeta(patch);
    if (!reply.more && store.outbox.size === 0) return;
    if (!reply.more && changes.length === 0) return;
  }
}

export function startSync(): void {
  store.onChange = () => scheduleSync();
  window.addEventListener('online', () => scheduleSync(0));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleSync(0);
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') void syncNow();
  }, 30_000);
  scheduleSync(0);
}
