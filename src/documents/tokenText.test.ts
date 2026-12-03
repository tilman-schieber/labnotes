import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOtherSpelling, textFor, writtenText } from './tokenText.ts';

test('a token reads as written and knows its standard spelling', () => {
  assert.equal(writtenText({ label: 'Methanol', text: 'methanol' }), 'methanol');
  assert.equal(writtenText({ label: 'Methanol', text: null }), 'Methanol');
  assert.equal(writtenText({ label: 'Methanol', text: '  ' }), 'Methanol');
  assert.equal(hasOtherSpelling({ label: 'Methanol', text: 'MeOH' }), true);
  assert.equal(hasOtherSpelling({ label: 'Methanol' }), false);
});

test('only words that differ from the label are stored', () => {
  assert.equal(textFor('methanol', 'Methanol'), 'methanol');
  assert.equal(textFor('Methanol', 'Methanol'), null);
  assert.equal(textFor(' MeOH ', 'Methanol'), 'MeOH');
});
