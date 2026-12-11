// Reviewing what Claude found in a meal (AI tab), all items on one screen. Each item says plainly
// what will happen to the foods and what goes in today's diary:
//
// - SAVED FOOD: one of your foods, as it is.
// - UPDATE: one of your foods with Claude's numbers instead of the saved ones, and Claude's reason.
//   A food already in the diary gets a new version (past days keep the old numbers).
// - NEW FOOD: saved to your foods.
//
// The food line is per the food's serving (what's saved); the "Today" line is the amount eaten,
// which can be changed here. Saved foods Claude considered but rejected show under "Close, but not
// picked", one tap to use instead. Any item can be edited, matched to another saved food, or removed.
// Nothing is saved until "Add", which saves the foods and adds every item at once.

import { useState } from 'react';
import { createPortal } from 'react-dom';
import { add as addMacros, dayTotals, scaled, ZERO, type Macros } from '../../core/macros.ts';
import { addMeal, foodHasHistory, localToday } from '../../core/ops.ts';
import type { Food } from '../../core/types.ts';
import type { EstimateItem, ItemKind, ItemMacros } from '../api.ts';
import { store } from '../store.ts';
import { longDate, num, parsePositive, useSettings, useStore } from '../util.ts';
import { FoodForm } from './FoodForm.tsx';
import { FoodList, SearchBar, useFoodSearch } from './FoodPicker.tsx';
import { FloatField, Sheet } from './Sheet.tsx';

const MACROS = ['calories', 'protein', 'carbs', 'fat', 'fiber'] as const;

interface Row {
  key: number;
  est: EstimateItem;
  kind: ItemKind;
  foodId: string | null;
  /** The food as it will be saved, for 'update' and 'new'. */
  food: Food | null;
  amount: string;
  why: string;
}

const numbersOf = (m: ItemMacros): ItemMacros => ({ calories: m.calories, protein: m.protein, carbs: m.carbs, fat: m.fat, fiber: m.fiber });

/** Same test as the server's: worth a new version? */
function differs(a: ItemMacros, b: ItemMacros): boolean {
  return MACROS.some((m) => Math.abs(a[m] - b[m]) > Math.max(1, 0.05 * Math.max(a[m], b[m])));
}

function newFood(est: EstimateItem): Food {
  return {
    name: est.name, brand: est.brand ?? null, barcode: null, baseAmount: est.serving, unit: est.servingUnit,
    ...numbersOf(est), source: 'ai',
  };
}

function startRow(est: EstimateItem, key: number): Row {
  const saved = est.foodId ? store.get('foods', est.foodId) : undefined;
  const base = { key, est, amount: num(est.amount), why: est.reason };
  if (!saved || est.kind === 'new') return { ...base, kind: 'new', foodId: null, food: newFood(est) };
  if (est.kind === 'update') return { ...base, kind: 'update', foodId: est.foodId, food: { ...saved, ...numbersOf(est) } };
  return { ...base, kind: 'use', foodId: est.foodId, food: null };
}

const line = (m: Macros) =>
  `${Math.round(m.calories)} kcal · P ${num(m.protein, 1)} · C ${num(m.carbs, 1)} · F ${num(m.fat, 1)} · Fib ${num(m.fiber, 1)}`;

export function AiReview(props: { items: EstimateItem[]; note: string; model: string; date: string; onAdded: () => void }) {
  useStore();
  const [rows, setRows] = useState<Row[]>(() => props.items.map(startRow));
  const [editing, setEditing] = useState<number | null>(null);
  const [matching, setMatching] = useState<number | null>(null);
  const today = localToday();

  const update = (key: number, change: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...change } : r)));
  const amounts = rows.map((r) => parsePositive(r.amount));
  const foodOf = (r: Row) => r.food ?? store.get('foods', r.foodId!);
  let total = ZERO;
  rows.forEach((r, i) => {
    const f = foodOf(r);
    if (f && amounts[i] !== null) total = addMacros(total, scaled(f, amounts[i]!));
  });
  const missing = rows.filter((r, i) => amounts[i] === null || !foodOf(r)).length;
  const ready = rows.length > 0 && amounts.every((a) => a !== null) && rows.every((r) => foodOf(r));

  const add = () => {
    if (!ready) return;
    void store.commit(addMeal(store, props.date, rows.map((r, i) => ({
      foodId: r.kind === 'new' ? null : r.foodId,
      food: r.kind === 'use' ? null : r.food,
      amount: amounts[i]!,
    }))));
    props.onAdded();
  };

  /** The item is this saved food instead, as it is; the amount stays if it's in the same unit. */
  const pick = (r: Row, f: Food & { id: string }, why: string) => {
    const sameUnit = f.unit.toLowerCase() === (foodOf(r)?.unit ?? r.est.servingUnit).toLowerCase();
    update(r.key, { kind: 'use', foodId: f.id, food: null, why, amount: sameUnit ? r.amount : num(f.baseAmount) });
  };

  const editRow = editing === null ? undefined : rows.find((r) => r.key === editing);
  const matchRow = matching === null ? undefined : rows.find((r) => r.key === matching);

  return (
    <div className="pad ai-review">
      <div className="ai-head">
        <b className="ai-prompt">Check before adding:</b>
        <span className="tag">{props.model.toUpperCase()}</span>
      </div>
      {props.note && <p className="muted small">{props.note}</p>}
      <div className="cards">
        {rows.map((r, i) => (
          <ItemCard
            key={r.key}
            row={r}
            today={today}
            amount={amounts[i]}
            onAmount={(amount) => update(r.key, { amount })}
            onKind={(kind) => {
              const saved = store.get('foods', r.foodId!)!;
              update(r.key, kind === 'use'
                ? { kind, food: null, why: 'You kept the saved numbers.' }
                : { kind, food: { ...saved, ...numbersOf(r.est) }, why: r.est.kind === 'update' ? r.est.reason : "You chose Claude's numbers." });
            }}
            onEdit={() => setEditing(r.key)}
            onMatch={() => setMatching(r.key)}
            onPick={(f, why) => pick(r, f, why)}
            onRemove={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
          />
        ))}
        {rows.length === 0 && <p className="empty">Nothing left to add.</p>}
      </div>
      <div className="ai-footer">
        {rows.length > 0 && <MealTotal total={total} count={rows.length} missing={missing} date={props.date} />}
        <button className="wide" disabled={!ready} onClick={add}>
          Add {rows.length === 1 ? 'it' : `${rows.length} items`} to {longDate(props.date)}
        </button>
      </div>

      {editRow && createPortal(
        <FoodForm
          title={editRow.kind === 'new' ? 'New Food' : 'Edit Saved Food'}
          foodId={editRow.kind === 'new' ? undefined : editRow.foodId!}
          initial={foodOf(editRow)}
          note={editRow.kind === 'new' ? 'Saved to your foods when you add the meal.' : 'Saved when you add the meal.'}
          onClose={() => setEditing(null)}
          onSubmit={(food) => {
            setEditing(null);
            if (editRow.kind === 'new') return update(editRow.key, { food, why: 'You edited it.' });
            const saved = store.get('foods', editRow.foodId!)!;
            const same = JSON.stringify({ ...saved, replacedBy: null }) === JSON.stringify({ ...saved, ...food, replacedBy: null });
            update(editRow.key, same
              ? { kind: 'use', food: null, why: 'You kept the saved food.' }
              : { kind: 'update', food, why: 'You edited the saved food.' });
          }}
        />,
        document.body,
      )}
      {matchRow && createPortal(
        <MatchSheet
          row={matchRow}
          onClose={() => setMatching(null)}
          onPick={(f) => { setMatching(null); pick(matchRow, f, 'You picked this saved food.'); }}
          onNew={() => {
            setMatching(null);
            update(matchRow.key, { kind: 'new', foodId: null, food: newFood(matchRow.est), why: 'You chose to save it as a new food.' });
          }}
        />,
        document.body,
      )}
    </div>
  );
}

/**
 * What Add will put in the diary, as a sanity check: the meal's calories and macros, and the day's
 * calories after adding it against the goal. Follows every change on the cards (amounts, numbers,
 * matches, removals); an item without a valid amount isn't counted, and says so.
 */
function MealTotal(props: { total: Macros; count: number; missing: number; date: string }) {
  const s = useStore();
  const goals = useSettings().goals;
  const day = dayTotals(props.date, {
    foods: new Map(s.list('foods').map((f) => [f.id, f])),
    diary: s.list('diary'),
    recurring: s.list('recurring'),
    overrides: s.list('overrides'),
  });
  const t = props.total;
  const after = day.calories + t.calories;
  return (
    <div className="ai-total">
      <div className="ai-total-head">
        <span className="ai-label">{props.count === 1 ? 'Adding' : `Adding ${props.count} items`}</span>
        <b className="ai-total-kcal">{Math.round(t.calories)} kcal</b>
      </div>
      <div className="ai-total-macros">
        <span><b>{num(t.protein, 1)}g</b> protein</span>
        <span><b>{num(t.carbs, 1)}g</b> carbs</span>
        <span><b>{num(t.fat, 1)}g</b> fat</span>
        <span><b>{num(t.fiber, 1)}g</b> fiber</span>
      </div>
      {props.missing > 0 && (
        <span className="ai-total-warn">{props.missing === 1 ? '1 item has' : `${props.missing} items have`} no amount, not counted.</span>
      )}
      {goals.calories > 0 && (
        <span className="muted small">
          Day after adding: <b className="text">{Math.round(after)}</b> / {Math.round(goals.calories)} kcal
          {' '}({Math.round(day.calories)} logged so far)
        </span>
      )}
    </div>
  );
}

function ItemCard(props: {
  row: Row;
  today: string;
  amount: number | null;
  onAmount: (v: string) => void;
  onKind: (k: 'use' | 'update') => void;
  onEdit: () => void;
  onMatch: () => void;
  onPick: (f: Food & { id: string }, why: string) => void;
  onRemove: () => void;
}) {
  const { row: r } = props;
  const saved = r.foodId ? store.get('foods', r.foodId) : undefined;
  const food = r.food ?? saved;
  if (!food) return null;
  const history = saved && r.kind === 'update' && foodHasHistory(store, r.foodId!, props.today);
  // Claude's own numbers for this saved food, when it was Claude's match and they're worth offering.
  const claudeDiffers = saved && r.foodId === r.est.foodId && r.est.saved && differs(numbersOf(r.est), numbersOf(saved));

  // Near misses: saved foods Claude considered and rejected, and Claude's own pick once you've
  // picked another. One tap uses one instead, which is how a missed match gets caught.
  const near = [
    ...(r.est.foodId && r.est.foodId !== r.foodId ? [{ foodId: r.est.foodId, why: "Claude's pick" }] : []),
    ...(r.est.alternatives ?? []),
  ]
    .filter((a, i, all) => a.foodId !== r.foodId && all.findIndex((b) => b.foodId === a.foodId) === i)
    .map((a) => ({ ...a, food: store.get('foods', a.foodId) }))
    .filter((a): a is typeof a & { food: Food } => !!a.food && !a.food.replacedBy);

  const badge = r.kind === 'new' ? 'New food' : r.kind === 'use' ? 'Saved food' : history ? 'Update · new version' : 'Update saved food';
  const effect = r.kind === 'new'
    ? 'Will be saved to your foods.'
    : r.kind === 'use'
      ? 'Used as saved, unchanged.'
      : history
        ? 'Saves a new version from today. Days already logged keep the old numbers.'
        : 'Changes the saved food (it isn\'t on any past day yet).';

  return (
    <div className={`card ai-item ${r.kind}`}>
      <div className="ai-item-top">
        <span className={`kind ${r.kind}`}>{badge}</span>
        <button className="icon" aria-label="Remove item" onClick={props.onRemove}>✕</button>
      </div>
      <b className="ai-item-name">{food.name}{food.brand ? <span className="muted"> · {food.brand}</span> : null}</b>
      {r.kind !== 'new' && saved && r.est.name.toLowerCase() !== saved.name.toLowerCase() && (
        <span className="muted small">Claude saw: {r.est.name}</span>
      )}
      <p className="ai-why">{r.why}</p>

      <div className="ai-block">
        <span className="ai-label">In your foods · per {num(food.baseAmount)} {food.unit}</span>
        {r.kind === 'update' && saved && <span className="was">{line(saved)}</span>}
        <span>{line(food)}</span>
        <span className="muted small">{effect}</span>
        {claudeDiffers && (r.kind === 'use'
          ? <button className="link left" onClick={() => props.onKind('update')}>Use Claude's numbers ({Math.round(r.est.calories)} kcal)</button>
          : <button className="link left" onClick={() => props.onKind('use')}>Keep my saved numbers</button>)}
      </div>

      <div className="ai-block">
        <span className="ai-label">Today</span>
        <div className="ai-today">
          <FloatField label="Amount" suffix={food.unit} inputMode="decimal" value={r.amount} onChange={(e) => props.onAmount(e.target.value)} />
          <span className="ai-today-kcal">{props.amount === null ? '—' : `${Math.round(scaled(food, props.amount).calories)} kcal`}</span>
        </div>
        {props.amount !== null && <span className="muted small">{line(scaled(food, props.amount))}</span>}
      </div>

      {near.length > 0 && (
        <div className="ai-block">
          <span className="ai-label">{r.kind === 'new' ? 'Close, but not picked' : 'Also close'}</span>
          {near.map((a) => (
            <div key={a.foodId} className="ai-near">
              <div className="ai-near-text">
                <span>{a.food.name}{a.food.brand ? <span className="muted"> · {a.food.brand}</span> : null}</span>
                <span className="muted small">
                  {a.why ? `${a.why} · ` : ''}{Math.round(a.food.calories)} kcal per {num(a.food.baseAmount)} {a.food.unit}
                </span>
              </div>
              <button className="outline" onClick={() => props.onPick({ ...a.food, id: a.foodId }, `You picked your saved "${a.food.name}".`)}>Use</button>
            </div>
          ))}
        </div>
      )}

      <div className="ai-item-actions">
        <button className="outline" onClick={props.onEdit}>Edit food</button>
        <button className="link" onClick={props.onMatch}>{r.kind === 'new' ? 'Search my foods' : 'Change match'}</button>
      </div>
    </div>
  );
}

/** Pick a different saved food for an item, or save it as a new one. */
function MatchSheet(props: { row: Row; onClose: () => void; onPick: (f: Food & { id: string }) => void; onNew: () => void }) {
  const [query, setQuery] = useState(() => props.row.est.name.toLowerCase().match(/[a-z]{3,}/)?.[0] ?? '');
  const foods = useFoodSearch(query, 'recent');
  return (
    <Sheet title="Which food is it?" onClose={props.onClose} tall>
      <p className="muted small">Claude saw “{props.row.est.name}”. Pick one of your foods, or save it as a new one.</p>
      <SearchBar query={query} setQuery={setQuery} autoFocus />
      {props.row.kind !== 'new' && <button className="outline wide skip" onClick={props.onNew}>Save as a new food</button>}
      <FoodList foods={foods} onPick={props.onPick} limit={30} />
    </Sheet>
  );
}
