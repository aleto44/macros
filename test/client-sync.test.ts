// The phone's half of the sync (src/web/store.ts and sync.ts), against the real server code: what a device keeps, what
// it sends, and that nothing it holds goes missing. The browser's database is a stand-in in memory.

import 'fake-indexeddb/auto';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/server/app.ts';
import { Store } from '../src/server/store.ts';
import { LocalStore, store as phone } from '../src/web/store.ts';
import { UNREACHABLE, syncNow } from '../src/web/sync.ts';
import type { Row } from '../src/core/types.ts';

Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });

type Body = { since: number; epoch?: string | null; changes: Row[] };
let n = 0;

/** A server with one paired phone (the app's own store) and a second device made of plain requests. */
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'macros-sync-'));
  let server = new Store(join(dir, 'macros.db'));
  const token = server.addClient('phone');
  const other = server.addClient('tablet');
  let app = createApp(server);
  const net = {
    requests: [] as Body[],
    /** Runs once, instead of the next request reaching the server. */
    instead: null as null | ((send: () => Promise<Response>) => Promise<Response>),
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    net.requests.push(JSON.parse(String(init!.body)));
    const send = async () => app.request(String(url), init);
    const once = net.instead;
    net.instead = null;
    return once ? once(send) : send();
  };
  await phone.open(`phone-${++n}`);
  await phone.wipe();
  await phone.setMeta({ token });
  t.after(() => {
    globalThis.fetch = real;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let cursor = 0;
  return {
    net, dir,
    get server() { return server; },
    /** The server stops and starts again with this file as its database. */
    replace(file: string) {
      server.close();
      server = new Store(file);
      app = createApp(server);
    },
    async tablet(changes: Row[] = [], since = cursor) {
      const res = await app.request('/api/sync', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${other}` }, body: JSON.stringify({ since, changes }),
      });
      const body = (await res.json()) as { cursor: number; rows: Row[] };
      cursor = body.cursor;
      return body.rows;
    },
  };
}

const weigh = (id: string, value: number) => phone.commit([{ table: 'weights', id, data: { date: '2026-01-02', value, unit: 'lb' } }]);
const remove = (id: string) => phone.commit([{ table: 'weights', id, data: null }]);
const many = (from: number, to: number) =>
  phone.commit(Array.from({ length: to - from }, (_, i) => ({ table: 'weights' as const, id: `w${from + i}`, data: { date: '2026-01-02', value: 100 + from + i, unit: 'lb' as const } })));
const row = (id: string, value: number, updatedAt: number): Row => ({ table: 'weights', id, updatedAt, deleted: false, data: { date: '2026-01-02', value, unit: 'lb' } });
const values = (list: { id: string; value?: number }[]) => Object.fromEntries(list.map((r) => [r.id, r.value]).sort());
const onPhone = () => values(phone.list('weights'));
const onServer = (s: Store) => values(s.all('weights').map((r) => ({ id: r.id, value: (r.data as { value: number }).value })));

async function synced() {
  await syncNow();
  assert.equal(phone.meta.lastError, null);
  assert.equal(phone.outbox.size, 0);
}

test('what is entered here reaches the server, and the other way round', async (t) => {
  const s = await setup(t);
  await weigh('a', 180);
  await s.tablet([row('b', 170, 1)]);
  await synced();
  assert.deepEqual(onServer(s.server), { a: 180, b: 170 });
  assert.deepEqual(onPhone(), { a: 180, b: 170 });
  await remove('b');
  await synced();
  assert.deepEqual(onServer(s.server), { a: 180 });
  const before = s.net.requests.length;
  await synced();
  assert.equal(s.net.requests.length, before + 1, 'nothing new: one request');
  assert.equal(s.net.requests.at(-1)!.changes.length, 0);
});

test('an entry changed while it is being sent goes out again', async (t) => {
  const s = await setup(t);
  await weigh('a', 180);
  s.net.instead = async (send) => {
    const res = await send();
    await weigh('a', 181);
    return res;
  };
  await synced();
  assert.deepEqual([onPhone(), onServer(s.server)], [{ a: 181 }, { a: 181 }]);
});

test('no connection, an error, or a lost answer: it stays queued and goes out later', async (t) => {
  const s = await setup(t);
  await weigh('a', 180);
  const troubles: [() => Promise<Response>, string][] = [
    [async () => { throw new TypeError('fetch failed'); }, UNREACHABLE],
    [async () => new Response('', { status: 502 }), 'Server answered 502'],
  ];
  for (const [answer, says] of troubles) {
    s.net.instead = answer;
    await syncNow();
    assert.deepEqual([phone.meta.lastError, phone.outbox.size, onServer(s.server)], [says, 1, {}]);
  }
  s.net.instead = async (send) => { await send(); throw new TypeError('gone'); };
  await syncNow();
  assert.equal(phone.outbox.size, 1);
  await synced();
  assert.deepEqual(onServer(s.server), { a: 180 });
});

test('the newest version wins, whichever side it is on', async (t) => {
  const s = await setup(t);
  await weigh('a', 180);
  await weigh('b', 180);
  await synced();
  await weigh('a', 181);
  await remove('b');
  const later = Date.now() + 60_000;
  await s.tablet([row('a', 150, later), row('b', 150, 5)]); // a newer edit there, and an older one
  await synced();
  assert.deepEqual([onPhone(), onServer(s.server)], [{ a: 150 }, { a: 150 }]);
  await weigh('a', 182); // newer than the other device's, though this clock is behind
  await synced();
  assert.deepEqual(onServer(s.server), { a: 182 });
});

test('more changes than fit in one request all arrive', async (t) => {
  const s = await setup(t);
  await many(0, 4500);
  await synced();
  assert.equal(Object.keys(onServer(s.server)).length, 4500);
});

test('a refused entry is counted, and the rest goes through', async (t) => {
  const s = await setup(t);
  await phone.commit([{ table: 'weights', id: 'bad', data: { date: 'yesterday', value: 1, unit: 'lb' } }]);
  await weigh('a', 180);
  await synced();
  assert.deepEqual([onServer(s.server), phone.meta.rejected], [{ a: 180 }, 1]);
});

test('closing the app loses nothing that was waiting', async (t) => {
  const s = await setup(t);
  await weigh('a', 180);
  await synced();
  await weigh('b', 181);
  const reopened = new LocalStore();
  await reopened.open(`phone-${n}`);
  assert.deepEqual([[...reopened.outbox.keys()], reopened.meta.epoch, reopened.meta.cursor], [['weights/b'], s.server.epoch, phone.meta.cursor]);
  assert.deepEqual(values(reopened.list('weights')), { a: 180, b: 181 });
});

test('a server put back from a backup gets everything entered since', async (t) => {
  const s = await setup(t);
  await many(0, 20);
  await synced();
  await s.tablet();
  const backup = join(s.dir, 'backup.db');
  s.server.backup(backup);
  // After the backup: new entries, a change and a deletion, all safely on the server.
  await many(20, 36);
  await weigh('w3', 999);
  await remove('w4');
  await synced();
  const all = onPhone();

  s.replace(backup);
  await s.tablet([row('t1', 50, 1), row('t2', 51, 1)]); // the other device was first
  await synced();
  assert.deepEqual(onServer(s.server), { ...all, t1: 50, t2: 51 });
  assert.deepEqual(onPhone(), { ...all, t1: 50, t2: 51 });
  assert.equal(s.server.all('weights').some((r) => r.id === 'w4'), false, 'deleted stays deleted');

  // And from then on as before.
  const before = s.net.requests.length;
  await weigh('new', 1);
  await synced();
  assert.deepEqual(s.net.requests.slice(before).map((r) => r.changes.length).filter(Boolean), [1]);
  assert.equal(onServer(s.server).new, 1);
});

test('a server put back from an older copy with the same identity (a rollback) does too', async (t) => {
  const s = await setup(t);
  await many(0, 10);
  await synced();
  const copy = join(s.dir, 'copy.db');
  s.server.db.exec(`VACUUM INTO '${copy}'`);
  await many(10, 15);
  await synced();
  s.replace(copy);
  await weigh('new', 1);
  await synced();
  assert.deepEqual(onServer(s.server), onPhone());
  assert.equal(Object.keys(onPhone()).length, 16);
  const epoch = s.server.epoch;
  await synced();
  assert.equal(s.server.epoch, epoch, 'once is enough');
});

test('the app closed, or the connection lost, halfway through sending everything again', async (t) => {
  const s = await setup(t);
  const backup = join(s.dir, 'backup.db');
  await weigh('a', 1);
  await synced();
  s.server.backup(backup);
  await many(0, 3000);
  await synced();
  s.replace(backup);
  // The first answer names the new database; the request with the first 2,000 records then fails.
  s.net.instead = async (send) => {
    const res = await send();
    s.net.instead = async () => { throw new TypeError('gone'); };
    return res;
  };
  await syncNow();
  assert.equal(phone.meta.lastError, UNREACHABLE);
  const reopened = new LocalStore();
  await reopened.open(`phone-${n}`);
  assert.deepEqual([reopened.outbox.size, reopened.meta.epoch, reopened.meta.cursor], [3001, s.server.epoch, 0], 'all of it is still queued');
  await synced();
  assert.equal(Object.keys(onServer(s.server)).length, 3001);
});

test('the first sync with a server that names its database sends nothing extra; one that does not is fine too', async (t) => {
  const s = await setup(t);
  await many(0, 5);
  s.net.instead = async (send) => {
    const { epoch: _, ...old } = (await (await send()).json()) as { epoch: string };
    return Response.json(old);
  };
  await synced();
  const count = s.net.requests.length;
  await phone.setMeta({ epoch: null });
  await synced();
  assert.equal(phone.meta.epoch, s.server.epoch);
  assert.deepEqual(s.net.requests.slice(count).map((r) => r.changes.length), [0]);
});

test('a backup has its own identity; the database keeps the one it had', async (t) => {
  const s = await setup(t);
  const mine = s.server.epoch;
  const [a, b] = [join(s.dir, 'a.db'), join(s.dir, 'b.db')];
  s.server.backup(a);
  s.server.backup(b);
  const of = (f: string) => { const d = new DatabaseSync(f); const e = (d.prepare("SELECT value FROM meta WHERE key = 'epoch'").get() as { value: string }).value; d.close(); return e; };
  assert.equal(new Set([mine, of(a), of(b)]).size, 3);
  assert.equal(s.server.epoch, mine);
  // Asking for more than there is, from a device that never heard of this database, changes nothing.
  await s.tablet([], 99);
  assert.equal(s.server.epoch, mine);
});

test('with a second window open that knows less, what the other one saved goes out too', async (t) => {
  const s = await setup(t);
  await weigh('a', 1);
  await synced();
  const backup = join(s.dir, 'backup.db');
  s.server.backup(backup);
  // The other window: one entry already sent, one change still waiting. This one hears of neither.
  const other = new LocalStore();
  await other.open(`phone-${n}`);
  await other.commit([{ table: 'weights', id: 'lunch', data: { date: '2026-01-02', value: 7, unit: 'lb' } }]);
  const sent = [...other.outbox.values()];
  await s.tablet(sent);
  await other.ackPushed(sent);
  await other.commit([{ table: 'weights', id: 'a', data: { date: '2026-01-02', value: 5, unit: 'lb' } }]);
  s.replace(backup);
  await synced();
  assert.deepEqual([onServer(s.server), onPhone()], [{ a: 5, lunch: 7 }, { a: 5, lunch: 7 }]);
});

test('an entry made while everything is being queued again', async (t) => {
  const s = await setup(t);
  await many(0, 300);
  await synced();
  const backup = join(s.dir, 'backup.db');
  s.server.backup(backup);
  await weigh('w1', 5);
  await synced();
  s.replace(backup);
  const real = phone.sendAllAgain.bind(phone);
  phone.sendAllAgain = async (epoch) => {
    const busy = real(epoch);
    await weigh('w1', 6);
    await weigh('late', 7);
    await busy;
  };
  t.after(() => { delete (phone as Partial<LocalStore>).sendAllAgain; });
  await synced();
  await synced();
  assert.deepEqual([onServer(s.server).w1, onServer(s.server).late], [6, 7]);
  assert.deepEqual(onServer(s.server), onPhone());
});

test('no room to queue it all: nothing is forgotten, and it works later', async (t) => {
  const s = await setup(t);
  await weigh('a', 1);
  await synced();
  const backup = join(s.dir, 'backup.db');
  s.server.backup(backup);
  await weigh('b', 2);
  await synced();
  const epoch = phone.meta.epoch;
  s.replace(backup);
  const put = IDBObjectStore.prototype.put;
  t.after(() => { IDBObjectStore.prototype.put = put; });
  IDBObjectStore.prototype.put = function (value, k) {
    const r = put.call(this, value, k);
    if ((value as { epoch?: string }).epoch && (value as { epoch?: string }).epoch !== epoch) this.transaction.abort();
    return r;
  };
  await syncNow();
  assert.notEqual(phone.meta.lastError, null);
  IDBObjectStore.prototype.put = put;
  const reopened = new LocalStore();
  await reopened.open(`phone-${n}`);
  assert.equal(reopened.meta.epoch, epoch);
  await synced();
  assert.deepEqual(onServer(s.server), { a: 1, b: 2 });
});
