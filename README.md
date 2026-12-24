# Macros

Macro and weight tracking: an offline-first PWA, with a sync server on laptop-server. It replaces the
Android app in `AndroidStudioProjects\SimpleMacroTracking`, whose data comes over through that app's
**Export All Data (JSON)** file. The plan is in [docs/plan.md](docs/plan.md); how it runs on the server is in
[docs/deployment.md](docs/deployment.md).

## Layout

- `src/core/`: shared by the server and the PWA. The data model (`types.ts`), macro math and the
  recurring-entry rules (`macros.ts`), what each action changes (`ops.ts`: adding food, recipes,
  recurring skips and edits, deleting a food), and record validation (`validate.ts`).
- `src/server/`: the server. `store.ts` (SQLite, sync, pairing), `app.ts` (HTTP API), `barcode.ts`
  (Open Food Facts), `import.ts` (the Android export), `main.ts` (command line).
- `src/web/`: the PWA (React). `store.ts` is the device's own copy of the data in IndexedDB plus the
  outbox of changes not yet sent; `sync.ts` sends and fetches in the background; `ui/` are the
  screens. `public/sw.js` keeps the app itself available offline.
- `test/`: `npm test`.

## Offline

The app reads and writes only its local copy, so everything works without a connection except
looking up a barcode that isn't in your foods yet and AI entries. Changes wait in the outbox
and go out when the server is reachable; the badge at the top shows what's waiting. Each device
pairs once with a one-time code (`pairing-code` on the server).

If the server's database is put back from a backup, nothing entered since is lost: each database has an identity
(`epoch`), a backup gets its own, and a device that meets another one than it knows sends everything it has again. The
newest version of each record wins. Both halves of the sync are tested together in `test/client-sync.test.ts`.

TypeScript runs directly on Node 24 (type stripping), so there is no build step for the server.
Write only erasable TypeScript: no `enum`, no `namespace`, no constructor parameter properties.

## Food search

Search (`src/core/search.ts`) ignores case, accents, spaces and punctuation, and needs every word
somewhere in the name, brand or barcode: "chick fil a", "chickfila" and "chick-fil-a" all find
"Chick-fil-A", and "mcdonalds" finds "McDonald's".

## Food versions

Diary entries store a food and an amount, and days are totalled from the food's current numbers. So
changing the numbers of a food that's already in the diary makes a new version (`saveFood` in
`ops.ts`). Past days keep the old version, which is marked `replacedBy` and hidden from lists, search,
barcode matches and AI. Recurring entries switch to the new version from today, and recipes switch
to it and recalculate. A food that was never eaten, or a change to the name only, is edited in place.

Adding a food starts at the amount you added last time (in the same unit, older versions included),
or at its base amount if you never have.

## AI entries

The AI tab sends Claude the description or photo plus all your current foods, with their servings,
numbers and how often you eat them, so it can reuse a food instead of making a duplicate. Each item
comes back as one of three (`src/server/ai.ts`), with a one-line reason, and the review screen
(`src/web/ui/AiReview.tsx`) shows them all at once:

- **Saved food**: one of your foods, unchanged.
- **Update**: one of your foods whose numbers Claude thinks are wrong (calories that don't fit the
  macros, or more than ~20% off typical values), with its numbers instead. Shows old and new; a food
  already in the diary gets a new version. Small differences and recipes are never updates.
- **New food**: saved under a plain, reusable name with a reusable serving (100 g, 1 slice, a label's).
  The brand goes in its own field, not the name.

Under each item, saved foods Claude considered but rejected ("Close, but not picked") show with the
reason and a **Use** button, so a match Claude missed takes one tap to fix.

Each card keeps the food's serving ("In your foods · per 100 g") apart from what's eaten ("Today:
150 g"). Any item can be edited, matched to another saved food, or removed. Nothing is saved until
**Add**, which saves the foods and adds every item at once (`addMeal` in `ops.ts`).

Pinned above **Add**, the meal's total calories and macros, and the day's calories after adding it
against the goal, as a sanity check. They follow every change on the cards; an item without a valid
amount isn't counted, and says so.

## How sync works

- Every record is `{ table, id, updatedAt, deleted, data }`. New ids are random UUIDs, made on the
  device. A delete is a record with `deleted: true` and no data.
- `POST /api/sync` with `{ since, changes }` pushes a device's queued changes and returns
  everything stored after `since`, plus a new `cursor`. If `more` is true, call it again.
- Conflicts are last-write-wins on `updatedAt`. A push that loses gets the newer version back.
- A recurring entry's override for a day has the id `recurringId@date`, so there's only ever one.
- Clients sign in with a token: `Authorization: Bearer <token>`.

## Commands

```
npm run build                                  # type-check and build the PWA into dist/
npm run server                                 # serve the API and dist/ on :8770 with ./data
npm run dev                                    # PWA with live reload on :5173, /api -> :8770
npm run cli -- pairing-code                    # one-time code to pair a device (15 minutes)
npm run cli -- add-client "pixel"              # token for a new device (shown once)
npm run cli -- clients
npm run cli -- import macro-backup.json        # import the Android export (safe to repeat)
npm run cli -- import macro-backup.json --dry-run
npm run cli -- backup copy.db                  # consistent copy while running
npm test
npm run typecheck
```

`import` checks itself. It compares every day's calories and macros (diary plus recurring entries)
computed from the old tables with the same days computed from what it stored, and exits non-zero
on any difference.

Never commit an export file or `data/`: they hold personal data (`.gitignore` covers both).
