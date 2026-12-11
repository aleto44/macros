// Search the food database, recently used first (as in the old app). Used to add to the diary, to pick a
// recipe ingredient, and as the Foods tab.

import { useMemo, useState } from 'react';
import { lastUsed } from '../../core/ops.ts';
import { foodMatches, searchWords } from '../../core/search.ts';
import type { Food } from '../../core/types.ts';
import type { WithId } from '../../core/macros.ts';
import { num, useStore } from '../util.ts';
import { Icon } from './icons.tsx';

export type Sort = 'recent' | 'az';

export function useFoodSearch(query: string, sort: Sort, opts: { includeRecipes?: boolean } = {}): WithId<Food>[] {
  const s = useStore();
  const v = s.getVersion();
  const used = useMemo(() => lastUsed(s.list('diary')), [v]);
  return useMemo(() => {
    const words = searchWords(query);
    const list = s.list('foods').filter((f) => {
      if (f.source === 'import') return false; // hidden, as in the old app
      if (f.replacedBy) return false; // an older version, kept for past days
      if (f.source === 'recipe' && opts.includeRecipes === false) return false;
      return foodMatches(f, words);
    });
    const byName = (a: WithId<Food>, b: WithId<Food>) => a.name.localeCompare(b.name);
    if (sort === 'az') return list.sort(byName);
    return list.sort((a, b) => (used.get(b.id) ?? '').localeCompare(used.get(a.id) ?? '') || byName(a, b));
  }, [v, query, sort, opts.includeRecipes]);
}

const TAG: Record<Food['source'], string> = { manual: 'MANUAL', barcode: 'BARCODE', ai: 'AI', import: '', recipe: 'RECIPE' };

/** Food cards as in the old app: name and source, "brand · per X unit", and the macros. */
export function FoodList(props: { foods: WithId<Food>[]; onPick: (f: WithId<Food>) => void; limit?: number }) {
  const [shown, setShown] = useState(props.limit ?? 60);
  const list = props.foods.slice(0, shown);
  return (
    <div className="cards">
      {props.foods.length === 0 && <p className="empty">No foods match.</p>}
      {list.map((f) => (
        <button key={f.id} className="card food" onClick={() => props.onPick(f)}>
          <div className="food-top">
            <span className="entry-name">{f.name}</span>
            <span className="tag">{TAG[f.source]}</span>
          </div>
          <span className="entry-sub">{f.brand ? `${f.brand} · ` : ''}per {num(f.baseAmount)} {f.unit}</span>
          <span className="entry-sub">
            Cal {Math.round(f.calories)} · P {Math.round(f.protein)}g · C {Math.round(f.carbs)}g · F {Math.round(f.fat)}g
          </span>
        </button>
      ))}
      {props.foods.length > shown && (
        <button className="link center" onClick={() => setShown(shown + 100)}>Show more ({props.foods.length - shown} left)</button>
      )}
    </div>
  );
}

export function SearchBar(props: { query: string; setQuery: (q: string) => void; autoFocus?: boolean }) {
  return (
    <label className="search">
      <Icon name="search" size={26} />
      <input type="search" placeholder="Search foods..." autoFocus={props.autoFocus} value={props.query} onChange={(e) => props.setQuery(e.target.value)} />
    </label>
  );
}
