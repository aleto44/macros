// The HTTP API. Everything under /api needs a client token (Authorization: Bearer ...), except
// /api/ping (the container's health check) and /api/version (what's deployed).

import { Hono } from 'hono';
import { checkRow } from '../core/validate.ts';
import type { Row } from '../core/types.ts';
import type { Store } from './store.ts';
import { lookupOpenFoodFacts, type BarcodeLookup } from './barcode.ts';
import { AI_MODELS, PHOTO_TYPES, estimate, runClaude, type ClaudeRunner, type MealPhoto } from './ai.ts';
import type { AiModel, DiaryEntry, Food } from '../core/types.ts';

export interface AppOptions {
  version?: Record<string, string>;
  lookupBarcode?: BarcodeLookup;
  runClaude?: ClaudeRunner;
}

/** Most changes one sync request may push. */
export const MAX_PUSH = 5000;

type Env = { Variables: { client: { id: number; name: string } } };

export function createApp(store: Store, opts: AppOptions = {}): Hono<Env> {
  const app = new Hono<Env>();

  app.get('/api/ping', (c) => c.text('ok'));
  app.get('/api/version', (c) => c.json(opts.version ?? {}));

  /** A new device trades a pairing code (`pairing-code` on the server) for its token. */
  app.post('/api/pair', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown; name?: unknown };
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 60) : 'device';
    const token = typeof body.code === 'string' ? store.redeemPairingCode(body.code, name) : null;
    if (!token) return c.json({ error: 'That code is wrong or has expired. Make a new one on the server.' }, 403);
    return c.json({ token });
  });

  app.use('/api/*', async (c, next) => {
    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const client = token ? store.checkToken(token) : null;
    if (!client) return c.json({ error: 'not signed in' }, 401);
    c.set('client', client);
    await next();
  });

  /** Paired devices, for Settings. `current` marks the one asking. */
  app.get('/api/clients', (c) => {
    const me = c.get('client').id;
    return c.json(store.listClients().map((d) => ({ ...d, current: d.id === me })));
  });

  /** Unpairs a device: its token stops working at once. A device may remove itself. */
  app.delete('/api/clients/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || !store.removeClient(id)) return c.json({ error: 'no such device' }, 404);
    return c.body(null, 204);
  });

  /**
   * One sync round: push the client's outbox, then pull what changed since its cursor.
   * Body: { since: number, epoch: string | null, changes: Row[] }.
   * Reply: { epoch, cursor, more, rows, rejected: [{ id, table, reason }] }. `epoch` is the database's identity
   * (store.ts): when it isn't the one the client knows, the client sends all its records again. `rows` includes stored
   * versions that won over a pushed change (they're newer); the client just upserts all of them.
   * When `more` is true, the client calls again with the new cursor (and no changes).
   */
  app.post('/api/sync', async (c) => {
    let body: { since?: unknown; epoch?: unknown; changes?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'body must be JSON' }, 400);
    }
    const since = typeof body.since === 'number' && body.since >= 0 ? body.since : 0;
    const changes = Array.isArray(body.changes) ? body.changes : [];
    if (changes.length > MAX_PUSH) return c.json({ error: `at most ${MAX_PUSH} changes per request` }, 413);

    const valid: Row[] = [];
    const rejected: { id: unknown; table: unknown; reason: string }[] = [];
    for (const ch of changes) {
      const reason = checkRow(ch);
      if (reason) rejected.push({ id: (ch as Row)?.id, table: (ch as Row)?.table, reason });
      else valid.push(ch as Row);
    }
    store.noticeOlderCopy(body.epoch, since);
    const { stale } = store.apply(valid);
    const pulled = store.pull(since);
    // A stored version that beat a pushed change may be older than the cursor; send it anyway.
    const have = new Set(pulled.rows.map((r) => `${r.table}/${r.id}`));
    const rows = pulled.rows.concat(stale.filter((r) => !have.has(`${r.table}/${r.id}`)));
    return c.json({ epoch: store.epoch, cursor: pulled.cursor, more: pulled.more, rows, rejected });
  });

  /**
   * AI entry: { text, model, photo? } -> { items, note, model }. `photo` is { mediaType, data } with
   * base64 data (the app shrinks it first); with a photo the text is optional. Items aren't saved;
   * the app shows them for review. At most two estimates run at once.
   */
  let running = 0;
  app.post('/api/ai/estimate', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown; model?: unknown; photo?: unknown };
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    let photo: MealPhoto | undefined;
    if (body.photo != null) {
      const p = body.photo as { mediaType?: unknown; data?: unknown };
      if (!PHOTO_TYPES.includes(p.mediaType as MealPhoto['mediaType']) || typeof p.data !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(p.data)) {
        return c.json({ error: 'That photo is not a JPEG, PNG or WebP image.' }, 400);
      }
      if (p.data.length > 7_000_000) return c.json({ error: 'That photo is too big (5 MB at most).' }, 413);
      photo = { mediaType: p.mediaType as MealPhoto['mediaType'], data: p.data };
    }
    if ((!text && !photo) || text.length > 2000) return c.json({ error: 'Describe what you ate (up to 2000 characters), or add a photo.' }, 400);
    const model = AI_MODELS.includes(body.model as AiModel) ? (body.model as AiModel) : 'haiku';
    if (running >= 2) return c.json({ error: 'Two estimates are already running; try again in a moment.' }, 429);
    running++;
    try {
      const foods = store.all('foods').map((r) => ({ ...(r.data as Food), id: r.id }));
      const diary = store.all('diary').map((r) => r.data as DiaryEntry);
      return c.json(await estimate(text, model, foods, diary, opts.runClaude ?? runClaude, photo));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    } finally {
      running--;
    }
  });

  /** Open Food Facts lookup: { food } (not saved; the device saves it), or 404. */
  app.get('/api/barcode/:code', async (c) => {
    const code = c.req.param('code');
    if (!/^\d{6,14}$/.test(code)) return c.json({ error: 'not a barcode' }, 400);
    try {
      const food = await (opts.lookupBarcode ?? lookupOpenFoodFacts)(code);
      return food ? c.json({ food }) : c.json({ error: 'Not found in Open Food Facts' }, 404);
    } catch (e) {
      return c.json({ error: `Barcode lookup failed: ${(e as Error).message}` }, 502);
    }
  });

  return app;
}
