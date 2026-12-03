import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canCreateDraft, exactNameAtStart, looksLikeProse } from './pickerRules.ts';

test('short names are names', () => {
  for (const query of ['Benz', 'Dry toluene', 'Lysis buffer stock', 'Sodium chloride solution']) {
    assert.equal(looksLikeProse(query), false, query);
    assert.equal(canCreateDraft(query), true, query);
  }
});

test('sentence punctuation ends the name', () => {
  assert.equal(looksLikeProse('toluene.'), true);
  assert.equal(looksLikeProse('toluene,'), true);
});

test('more than three words is prose', () => {
  assert.equal(looksLikeProse('toluene and some more words'), true);
});

test('a stop word after the first word is prose', () => {
  assert.equal(looksLikeProse('toluene was'), true);
  assert.equal(looksLikeProse('Et2O and'), true);
  assert.equal(looksLikeProse('toluene added'), true);
  // The first word may be anything, including a word from the list.
  assert.equal(looksLikeProse('Dry'), false);
  assert.equal(looksLikeProse('The compound'), false);
});

test('empty query cannot create', () => {
  assert.equal(canCreateDraft('   '), false);
});

test('prepositions after a name are prose', () => {
  assert.equal(looksLikeProse('Benzoic acid in'), true);
  assert.equal(looksLikeProse('Kanamycin stock of'), true);
  assert.equal(canCreateDraft('Benzoic acid in'), false);
});

test('a registry name at the start of prose is found', () => {
  const options = [{ label: 'Brine' }, { label: 'Acetic' }, { label: 'Acetic acid' }];
  assert.equal(exactNameAtStart('Brine and', options)?.label, 'Brine');
  assert.equal(exactNameAtStart('brine.', options)?.label, 'Brine');
  assert.equal(exactNameAtStart('Acetic acid, then', options)?.label, 'Acetic acid');
  assert.equal(exactNameAtStart('Brines and', options), null);
  assert.equal(exactNameAtStart('Brine', options), null);
});
