import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foodMatches, searchWords } from '../src/core/search.ts';

const food = (name: string, brand: string | null = null) => ({ name, brand, barcode: null });
const finds = (query: string, f: ReturnType<typeof food>) => foodMatches(f, searchWords(query));

test('search ignores dashes, spaces and apostrophes', () => {
  const cfa = food('Chick-fil-A nuggets');
  for (const q of ['chick fil a', 'chickfila', 'Chick-fil-A', 'chick-fil-a nuggets', 'chickfil nug']) assert.ok(finds(q, cfa), q);
  assert.ok(finds('chick-fil-a', food('Chick fil A sandwich')));
  assert.ok(finds('mcdonalds', food("McDonald's fries")));
  assert.ok(finds('fries', food('Large', "McDonald's fries")));
});

test('search ignores accents and needs every word', () => {
  assert.ok(finds('jalapeno', food('Jalapeño poppers')));
  assert.ok(!finds('chick fil a salad', food('Chick-fil-A nuggets')));
  assert.deepEqual(searchWords('  -  '), []);
  assert.ok(finds('', food('anything')));
});
