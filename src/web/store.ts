// The device's copy of all data, kept in IndexedDB and in memory. The UI reads and writes only
// this, so it works offline; sync.ts trades changes with the server in the background.
//
// - `tables`: every record this device knows, tombstones included (they matter for conflicts).
// - `outbox`: local changes not yet accepted by the server, the latest per record.
// - `meta`: sign-in token, sync cursor and status.

import { openDB, type IDBPDatabase } from 'idb';
import { TABLES, type Row, type TableName, type TableTypes } from '../core/types.ts';
import type { Snapshot, Write } from '../core/ops.ts';
import type { WithId } from '../core/macros.ts';

export interface Meta {
  token: string | null;
  deviceName: string;
  cursor: number;
  /** The server database the cursor belongs to; null until the first sync that names it. */
  epoch: string | null;
  lastSync: number | null;
  lastError: string | null;
  /** Changes the server refused (invalid), with the last reason. */
  rejected: number;
  rejectedReason: string | null;
}

const DEFAULT_META: Meta = {
  token: null, deviceName: '', cursor: 0, epoch: null, lastSync: null, lastError: null, rejected: 0, rejectedReason: null,
};

const key = (table: string, id: string) => `${table}/${id}`;

type Listener = () => void;

export class LocalStore implements Snapshot {
  private db!: IDBPDatabase;
  private tables = new Map<TableName, Map<string, Row>>(TABLES.map((t) => [t, new Map()]));
  readonly outbox = new Map<string, Row>();
  meta: Meta = { ...DEFAULT_META };
  private version = 0;
  private listeners = new Set<Listener>();
  private listCache = new Map<TableName, { version: number; rows: WithId<unknown>[] }>();
  /** Called after every local change (sync.ts schedules a push). */
  onChange: () => void = () => {};

  async open(name = 'macros'): Promise<void> {
    this.db = await openDB(name, 1, {
      upgrade(db) {
        db.createObjectStore('records');
        db.createObjectStore('outbox');
        db.createObjectStore('meta');
      },
    });
    const [records, outbox, meta] = await Promise.all([
      this.db.getAll('records') as Promise<Row[]>,
      this.db.getAll('outbox') as Promise<Row[]>,
      this.db.get('meta', 'meta') as Promise<Meta | undefined>,
    ]);
    for (const r of records) this.tables.get(r.table)?.set(r.id, r);
    for (const r of outbox) this.outbox.set(key(r.table, r.id), r);
    this.meta = { ...DEFAULT_META, ...meta };
    this.bump();
  }

  // ── Reading ──────────────────────────────────────────────────────────────

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getVersion = (): number => this.version;

  private bump(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  get<T extends TableName>(table: T, id: string): TableTypes[T] | undefined {
    const r = this.tables.get(table)!.get(id);
    return r && !r.deleted ? (r.data as TableTypes[T]) : undefined;
  }

  /** Live records of a table, with ids. The same array until something changes. */
  list<T extends TableName>(table: T): WithId<TableTypes[T]>[] {
    const cached = this.listCache.get(table);
    if (cached && cached.version === this.version) return cached.rows as WithId<TableTypes[T]>[];
    const rows: WithId<TableTypes[T]>[] = [];
    for (const r of this.tables.get(table)!.values()) {
      if (!r.deleted) rows.push({ ...(r.data as TableTypes[T]), id: r.id });
    }
    this.listCache.set(table, { version: this.version, rows });
    return rows;
  }

  count(): number {
    let n = 0;
    for (const t of this.tables.values()) n += t.size;
    return n;
  }

  /** Everything as rows (for a backup download). */
  allRows(): Row[] {
    return [...this.tables.values()].flatMap((t) => [...t.values()]);
  }

  // ── Local changes ────────────────────────────────────────────────────────

  /** Applies the writes here at once and queues them for the server. */
  async commit(writes: Write[]): Promise<void> {
    if (!writes.length) return;
    const now = Date.now();
    const rows: Row[] = [];
    for (const w of writes) {
      const existing = this.tables.get(w.table)!.get(w.id);
      // Always newer than what's here, even if the clock is behind another device's.
      const updatedAt = Math.max(now, (existing?.updatedAt ?? 0) + 1);
      const row = { table: w.table, id: w.id, updatedAt, deleted: w.data === null, data: w.data } as Row;
      this.tables.get(w.table)!.set(w.id, row);
      this.outbox.set(key(w.table, w.id), row);
      rows.push(row);
    }
    this.bump();
    const tx = this.db.transaction(['records', 'outbox'], 'readwrite');
    for (const r of rows) {
      tx.objectStore('records').put(r, key(r.table, r.id));
      tx.objectStore('outbox').put(r, key(r.table, r.id));
    }
    await tx.done;
    this.onChange();
  }

  // ── From the server ──────────────────────────────────────────────────────

  /**
   * Takes rows from the server, last-write-wins. A local change still waiting to go out that's
   * newer than the incoming row stays (it will win on the server too).
   */
  async applyRemote(incoming: Row[]): Promise<number> {
    const changed: Row[] = [];
    const dropOutbox: string[] = [];
    for (const r of incoming) {
      const k = key(r.table, r.id);
      const pending = this.outbox.get(k);
      if (pending && pending.updatedAt > r.updatedAt) continue;
      const local = this.tables.get(r.table)?.get(r.id);
      if (!this.tables.has(r.table)) continue;
      if (local && local.updatedAt > r.updatedAt) continue;
      if (pending) dropOutbox.push(k);
      if (local && local.updatedAt === r.updatedAt && local.deleted === r.deleted) continue;
      this.tables.get(r.table)!.set(r.id, r);
      changed.push(r);
    }
    for (const k of dropOutbox) this.outbox.delete(k);
    if (!changed.length && !dropOutbox.length) return 0;
    if (changed.length) this.bump();
    const tx = this.db.transaction(['records', 'outbox'], 'readwrite');
    for (const r of changed) tx.objectStore('records').put(r, key(r.table, r.id));
    for (const k of dropOutbox) tx.objectStore('outbox').delete(k);
    await tx.done;
    return changed.length;
  }

  /** The server has these; forget them unless they changed again meanwhile. */
  async ackPushed(pushed: Row[]): Promise<void> {
    const tx = this.db.transaction('outbox', 'readwrite');
    for (const r of pushed) {
      const k = key(r.table, r.id);
      if (this.outbox.get(k)?.updatedAt === r.updatedAt) {
        this.outbox.delete(k);
        tx.store.delete(k);
      }
    }
    await tx.done;
    this.bump();
  }

  /**
   * The server's database isn't the one this device synced with: it was put back from a backup. Queues every record
   * here, deleted ones too, and starts over at its beginning. The newest version of each record wins there, so what it
   * already has does no harm. Another window of the app may have saved newer ones than this window knows: those count.
   */
  async sendAllAgain(epoch: string): Promise<void> {
    // All or nothing: with the new epoch saved but not the queue, the rest would never go out.
    const tx = this.db.transaction(['records', 'outbox', 'meta'], 'readwrite');
    const saved = (await Promise.all([tx.objectStore('records').getAll(), tx.objectStore('outbox').getAll()])).flat() as Row[];
    const newest = new Map<string, Row>();
    for (const r of [...this.outbox.values(), ...this.allRows(), ...saved]) {
      const k = key(r.table, r.id);
      if (this.tables.has(r.table) && !(newest.get(k)?.updatedAt! >= r.updatedAt)) newest.set(k, r);
    }
    const puts = [...newest].flatMap(([k, r]) => [tx.objectStore('records').put(r, k), tx.objectStore('outbox').put(r, k)]);
    puts.push(tx.objectStore('meta').put({ ...this.meta, epoch, cursor: 0 }, 'meta'));
    await Promise.all([...puts, tx.done]);
    for (const [k, r] of newest) {
      const now = this.tables.get(r.table)!.get(r.id); // maybe changed again meanwhile: then that's queued already
      if (now && now.updatedAt > r.updatedAt) continue;
      this.tables.get(r.table)!.set(r.id, r);
      this.outbox.set(k, r);
    }
    this.meta = { ...this.meta, epoch, cursor: 0 };
    this.bump();
  }

  async setMeta(patch: Partial<Meta>): Promise<void> {
    this.meta = { ...this.meta, ...patch };
    this.bump();
    await this.db.put('meta', this.meta, 'meta');
  }

  /** Forgets everything on this device (unpair). The server keeps its copy. */
  async wipe(): Promise<void> {
    for (const t of this.tables.values()) t.clear();
    this.outbox.clear();
    this.meta = { ...DEFAULT_META };
    const tx = this.db.transaction(['records', 'outbox', 'meta'], 'readwrite');
    await Promise.all([tx.objectStore('records').clear(), tx.objectStore('outbox').clear(), tx.objectStore('meta').clear()]);
    await tx.done;
    this.bump();
  }
}

export const store = new LocalStore();
