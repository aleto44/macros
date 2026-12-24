// The server's database: every record of every table in one `records` table, plus the paired
// clients. Uses Node's built-in SQLite, so there is nothing native to build.
//
// Sync model: each stored change gets the next `seq`. A client pulls "everything after seq N" and
// remembers the last seq it saw. Pushes are last-write-wins on the client's `updatedAt`: an older
// change than what's stored is not applied, and the stored version is sent back instead.
//
// Epoch: this database's identity. A backup gets its own, so a database put back from one tells devices it isn't the
// one they synced with. They then send everything they have again (web/sync.ts), which brings back what's newer
// than the backup.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Row, TableName } from '../core/types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  tbl        TEXT    NOT NULL,
  id         TEXT    NOT NULL,
  data       TEXT,
  updated_at INTEGER NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  seq        INTEGER NOT NULL,
  PRIMARY KEY (tbl, id)
);
CREATE INDEX IF NOT EXISTS records_seq ON records (seq);
CREATE TABLE IF NOT EXISTS clients (
  token_hash TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER
);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code       TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

interface RecordRow {
  tbl: string;
  id: string;
  data: string | null;
  updated_at: number;
  deleted: number;
  seq: number;
}

function toRow(r: RecordRow): Row {
  return {
    table: r.tbl as TableName,
    id: r.id,
    updatedAt: r.updated_at,
    deleted: r.deleted === 1,
    data: r.data === null ? null : JSON.parse(r.data),
  };
}

export interface ApplyResult {
  applied: number;
  /** Changes older than what's stored: the stored versions, for the client to take. */
  stale: Row[];
}

export interface PullResult {
  rows: Row[];
  cursor: number;
  more: boolean;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    if (!this.epoch) this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', ?)").run(randomUUID());
  }

  get epoch(): string {
    return (this.db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get() as { value: string } | undefined)?.value ?? '';
  }

  /**
   * A device that synced with this very database, but further than it goes: this is an older copy of it that kept its
   * identity (`app-deploy macros rollback --with-data`). A new identity makes every device send everything again.
   */
  noticeOlderCopy(epoch: unknown, since: number): void {
    if (epoch !== this.epoch) return;
    if (since > (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM records').get() as { s: number }).s) setEpoch(this.db);
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Stores changes (already validated), last-write-wins. Equal times are applied (re-sends). */
  apply(changes: Row[]): ApplyResult {
    return this.tx(() => {
      let seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM records').get() as { s: number }).s;
      const get = this.db.prepare('SELECT * FROM records WHERE tbl = ? AND id = ?');
      const put = this.db.prepare(
        `INSERT INTO records (tbl, id, data, updated_at, deleted, seq) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tbl, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at,
           deleted = excluded.deleted, seq = excluded.seq`,
      );
      let applied = 0;
      const stale: Row[] = [];
      for (const c of changes) {
        const existing = get.get(c.table, c.id) as RecordRow | undefined;
        if (existing && existing.updated_at > c.updatedAt) {
          stale.push(toRow(existing));
          continue;
        }
        const data = c.deleted ? null : JSON.stringify(c.data);
        if (existing && existing.updated_at === c.updatedAt && existing.data === data && !!existing.deleted === c.deleted) {
          continue; // the same change again: nothing to do, and no new seq
        }
        put.run(c.table, c.id, data, c.updatedAt, c.deleted ? 1 : 0, ++seq);
        applied++;
      }
      return { applied, stale };
    });
  }

  /** Changes after `since`, oldest first, at most `limit`. */
  pull(since: number, limit = 5000): PullResult {
    const rows = this.db
      .prepare('SELECT * FROM records WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(since, limit + 1) as unknown as RecordRow[];
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    return { rows: page.map(toRow), cursor: page.length ? page[page.length - 1].seq : since, more };
  }

  /** Every live (not deleted) record of a table. */
  all<T extends TableName>(table: T): Row<T>[] {
    const rows = this.db
      .prepare('SELECT * FROM records WHERE tbl = ? AND deleted = 0 ORDER BY seq')
      .all(table) as unknown as RecordRow[];
    return rows.map(toRow) as Row<T>[];
  }

  counts(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT tbl, COUNT(*) AS n FROM records WHERE deleted = 0 GROUP BY tbl ORDER BY tbl')
      .all() as { tbl: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.tbl, r.n]));
  }

  /** A consistent copy of the database while it's in use (for the snapshot's pre()), with its own epoch. */
  backup(path: string): void {
    this.db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
    const copy = new DatabaseSync(path);
    setEpoch(copy);
    copy.close();
  }

  // ── Clients ──────────────────────────────────────────────────────────────

  /** Makes a token for a new device. Only its hash is stored; the token is shown once. */
  addClient(name: string): string {
    const token = randomBytes(32).toString('base64url');
    this.db
      .prepare('INSERT INTO clients (token_hash, name, created_at) VALUES (?, ?, ?)')
      .run(hashToken(token), name, Date.now());
    return token;
  }

  /** The device a token belongs to, or null when the token isn't known (or was removed). */
  checkToken(token: string): { id: number; name: string } | null {
    const hash = hashToken(token);
    const row = this.db.prepare('SELECT rowid AS id, name FROM clients WHERE token_hash = ?').get(hash) as
      | { id: number; name: string }
      | undefined;
    if (!row) return null;
    this.db.prepare('UPDATE clients SET last_seen = ? WHERE token_hash = ?').run(Date.now(), hash);
    return { id: row.id, name: row.name };
  }

  /** Removes a paired device: its token stops working at once. False when there's no such device. */
  removeClient(id: number): boolean {
    return this.db.prepare('DELETE FROM clients WHERE rowid = ?').run(id).changes > 0;
  }

  /** A one-time code a new device can trade for a token, good for `minutes`. */
  pairingCode(minutes = 15): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = randomBytes(8);
    const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    this.db.prepare('DELETE FROM pairing_codes WHERE expires_at < ?').run(Date.now());
    this.db.prepare('INSERT INTO pairing_codes (code, expires_at) VALUES (?, ?)').run(code, Date.now() + minutes * 60_000);
    return code;
  }

  /** Uses up a pairing code: a token for the new device, or null if the code is wrong or old. */
  redeemPairingCode(code: string, name: string): string | null {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return this.tx(() => {
      const row = this.db.prepare('SELECT expires_at FROM pairing_codes WHERE code = ?').get(normalized) as
        | { expires_at: number }
        | undefined;
      if (!row) return null;
      this.db.prepare('DELETE FROM pairing_codes WHERE code = ?').run(normalized);
      if (row.expires_at < Date.now()) return null;
      return this.addClient(name);
    });
  }

  listClients(): { id: number; name: string; createdAt: number; lastSeen: number | null }[] {
    return (this.db.prepare('SELECT rowid AS id, name, created_at, last_seen FROM clients ORDER BY created_at').all() as {
      id: number;
      name: string;
      created_at: number;
      last_seen: number | null;
    }[]).map((c) => ({ id: c.id, name: c.name, createdAt: c.created_at, lastSeen: c.last_seen }));
  }
}

function setEpoch(db: DatabaseSync): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('epoch', ?)").run(randomUUID());
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
