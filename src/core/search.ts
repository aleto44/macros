// Food search that ignores how a name is written: case, accents, spaces and punctuation. So
// "chick fil a", "chickfila" and "chick-fil-a" all find "Chick-fil-A", and "mcdonalds" finds
// "McDonald's".

import type { Food } from './types.ts';

/** Lowercase letters and digits only, accents dropped ("Café-Olé's" -> "cafeoles"). */
export function squash(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The query's words, each squashed; empty words (a lone "-") are dropped. */
export function searchWords(query: string): string[] {
  return query.split(/\s+/).map(squash).filter(Boolean);
}

/** Every word appears somewhere in the food's name, brand or barcode, ignoring spacing and punctuation. */
export function foodMatches(food: Pick<Food, 'name' | 'brand' | 'barcode'>, words: string[]): boolean {
  const hay = squash(`${food.name} ${food.brand ?? ''} ${food.barcode ?? ''}`);
  return words.every((w) => hay.includes(w));
}
