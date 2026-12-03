import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { allowsFreeContent, createTemplateDocument, extractDocumentTitle, normalizeTemplateDocument, type NotebookDocumentKind, markPlannedQuantities } from './templates.ts';

const KINDS: NotebookDocumentKind[] = ['group', 'project', 'experiment'];

const withTrailingParagraph = (document: JSONContent): JSONContent => ({
  ...document,
  content: [...(document.content ?? []), { type: 'paragraph' }]
});

test('normalization keeps trailing blocks exactly for the kinds that allow free content', () => {
  // The editor appends an empty trailing paragraph so there is somewhere to type. If the
  // normalizer strips it again for the same kind, the two take turns forever and the tab hangs,
  // so the two rules have to be driven by the same predicate.
  for (const kind of KINDS) {
    const withParagraph = withTrailingParagraph(createTemplateDocument(kind, 'Title'));
    const normalized = normalizeTemplateDocument(kind, withParagraph);
    assert.equal(
      JSON.stringify(normalized) === JSON.stringify(withParagraph),
      allowsFreeContent(kind),
      `${kind}: trailing paragraph survives normalization iff free content is allowed`
    );
  }
});

test('normalization is idempotent for every kind', () => {
  for (const kind of KINDS) {
    const once = normalizeTemplateDocument(kind, withTrailingParagraph(createTemplateDocument(kind, 'Title')));
    assert.deepEqual(normalizeTemplateDocument(kind, once), once, kind);
  }
});

test('group and project pages are reduced to their heading', () => {
  const messy: JSONContent = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Group 2' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'stray text' }] }
    ]
  };

  for (const kind of ['group', 'project'] as NotebookDocumentKind[]) {
    const normalized = normalizeTemplateDocument(kind, messy);
    assert.equal(normalized.content?.length, 1, kind);
    assert.equal(extractDocumentTitle(normalized, 'fallback'), 'Group 2');
  }

  assert.equal(normalizeTemplateDocument('experiment', messy).content?.length, 2);
});

test('a demoted title heading is restored to level 1', () => {
  const demoted: JSONContent = {
    type: 'doc',
    content: [{ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Still the title' }] }]
  };

  for (const kind of KINDS) {
    const first = normalizeTemplateDocument(kind, demoted).content?.[0];
    assert.equal(first?.type, 'heading', kind);
    assert.equal(first?.attrs?.level, 1, kind);
    assert.equal(extractDocumentTitle(normalizeTemplateDocument(kind, demoted), 'fallback'), 'Still the title');
  }
});

test('markPlannedQuantities records every amount as the plan, once', () => {
  const content = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Add ' }, { type: 'quantity', attrs: { value: 25, unit: 'mg' } }, { type: 'quantity', attrs: { value: 3, unit: 'mL', planned: { value: 2, unit: 'mL' } } }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'quantity', attrs: { value: 10, unit: 'min' } }] }] }] }
    ]
  };
  const marked = markPlannedQuantities(content);
  const paragraph = marked.content![0].content!;
  assert.deepEqual(paragraph[1].attrs, { value: 25, unit: 'mg', planned: { value: 25, unit: 'mg' } });
  assert.deepEqual(paragraph[2].attrs!.planned, { value: 2, unit: 'mL' }, 'an existing plan is kept');
  assert.deepEqual(marked.content![1].content![0].content![0].content![0].attrs!.planned, { value: 10, unit: 'min' });
  assert.equal(content.content[0].content![1].attrs!.planned, undefined, 'the input is not mutated');
});

test('a title keeps the names and amounts that were linked into it', () => {
  const content: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 1 },
        content: [
          { type: 'entityMention', attrs: { id: 'e1', label: 'Aspirin' } },
          { type: 'text', text: ' from ' },
          { type: 'entityMention', attrs: { id: 'e2', label: 'Salicylic acid' } },
          { type: 'text', text: ', ' },
          { type: 'quantity', attrs: { value: 2, unit: 'g' } }
        ]
      }
    ]
  };
  assert.equal(extractDocumentTitle(content, 'fallback'), 'Aspirin from Salicylic acid, 2 g');
});
