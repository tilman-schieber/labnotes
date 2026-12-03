import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { fetchEntityLabels } from '../../api/backend';
import { primeEntityTypes } from '../entityTypes';
import { buildMatcher, findRecognitions, type Matcher, type Recognition as RecognitionMatch } from '../recognition/matcher';
import { quantityRecognitionKey } from './QuantityRecognition';
import { hasOtherSpelling, standardLabel, textFor } from '../../documents/tokenText.ts';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    recognition: {
      // Turns the recognised text at `from`..`to` into an entity token.
      linkRecognized: (from: number, to: number) => ReturnType;
      // Links every recognised name in the document.
      linkAllRecognized: () => ReturnType;
      // Links the next recognised name or amount after the caret (wrapping around).
      linkNextRecognized: () => ReturnType;
      refreshRecognition: () => ReturnType;
      // Rewrites tokens written in other words ("methanol", "MeOH") to the registry's spelling;
      // only this entity's tokens when an id is given.
      useStandardSpelling: (entityId?: string) => ReturnType;
    };
  }
}

export const recognitionKey = new PluginKey<RecognitionState>('recognition');

type Hit = RecognitionMatch & { from: number; to: number };
type RecognitionState = { matcher: Matcher; decorations: DecorationSet; hits: Hit[] };

const REFRESH_MS = 60_000;

// Text nodes only; anything inside an atom (mention, quantity, reaction) is never text here.
function scan(doc: ProseMirrorNode, matcher: Matcher): Hit[] {
  const hits: Hit[] = [];
  if (!matcher.regex) {
    return hits;
  }
  doc.descendants((node, pos) => {
    // The title is the experiment's name, not prose: no hints there, and "Link all" leaves it be.
    if (pos === 0 && node.type.name === 'heading') {
      return false;
    }
    if (!node.isText || !node.text) {
      return;
    }
    for (const recognition of findRecognitions(node.text, matcher)) {
      hits.push({ ...recognition, from: pos + recognition.start, to: pos + recognition.end });
    }
  });
  return hits;
}

function decorate(doc: ProseMirrorNode, hits: Hit[]): DecorationSet {
  return DecorationSet.create(
    doc,
    hits.map((hit) =>
      Decoration.inline(hit.from, hit.to, {
        class: `entity-hint entity-hint-${hit.type}`,
        title: `Known ${hit.type}: ${hit.label} — click to link`,
        'data-entity-id': hit.entityId
      })
    )
  );
}

// Tokens whose words are not the registry's spelling, for the toolbar's offer.
function countOtherSpellings(doc: ProseMirrorNode): number {
  let count = 0;
  doc.descendants((node) => {
    if (node.type.name === 'entityMention' && hasOtherSpelling(node.attrs)) {
      count += 1;
    }
  });
  return count;
}

function withMatcher(state: EditorState, matcher: Matcher): RecognitionState {
  const hits = scan(state.doc, matcher);
  return { matcher, decorations: decorate(state.doc, hits), hits };
}

// Underlines plain-text occurrences of registry names so the writer can link them with one click
// (or never, if they prefer). Purely advisory: it changes nothing until asked.
export const Recognition = Extension.create({
  name: 'recognition',

  addStorage() {
    return { count: 0, loadedAt: 0, spellings: 0 };
  },

  addProseMirrorPlugins() {
    const extension = this;
    let matcher: Matcher = buildMatcher([]);

    const load = async () => {
      try {
        const entities = await fetchEntityLabels();
        primeEntityTypes(entities);
        matcher = buildMatcher(entities);
        extension.storage.loadedAt = Date.now();
        extension.editor.view.dispatch(extension.editor.state.tr.setMeta(recognitionKey, { matcher }));
      } catch {
        // Recognition is optional; the editor works without it.
      }
    };

    return [
      new Plugin<RecognitionState>({
        key: recognitionKey,
        state: {
          init: (_config, state) => {
            extension.storage.spellings = countOtherSpellings(state.doc);
            return withMatcher(state, matcher);
          },
          apply: (tr: Transaction, previous, _old, state) => {
            const meta = tr.getMeta(recognitionKey) as { matcher?: Matcher } | undefined;
            if (meta?.matcher) {
              const next = withMatcher(state, meta.matcher);
              extension.storage.count = next.hits.length;
              return next;
            }
            if (!tr.docChanged) {
              return previous;
            }
            extension.storage.spellings = countOtherSpellings(state.doc);
            const next = withMatcher(state, previous.matcher);
            extension.storage.count = next.hits.length;
            return next;
          }
        },
        props: {
          decorations: (state) => recognitionKey.getState(state)?.decorations ?? null,
          handleClick: (view, pos, event) => {
            const target = event.target as HTMLElement | null;
            if (!target?.classList.contains('entity-hint')) {
              return false;
            }
            const hit = recognitionKey.getState(view.state)?.hits.find((item) => item.from <= pos && pos <= item.to);
            if (!hit) {
              return false;
            }
            extension.editor.commands.linkRecognized(hit.from, hit.to);
            return true;
          }
        },
        view: () => {
          void load();
          const onFocus = () => {
            if (Date.now() - extension.storage.loadedAt > REFRESH_MS) {
              void load();
            }
          };
          extension.editor.on('focus', onFocus);
          const onEntitiesChanged = () => void load();
          window.addEventListener('labnotes:entities-changed', onEntitiesChanged);
          return {
            destroy: () => {
              extension.editor.off('focus', onFocus);
              window.removeEventListener('labnotes:entities-changed', onEntitiesChanged);
            }
          };
        }
      })
    ];
  },

  addKeyboardShortcuts() {
    return {
      'Mod-.': () => this.editor.commands.linkNextRecognized(),
      'Mod-Shift-l': () => this.editor.chain().linkAllRecognized().convertAllQuantities().run()
    };
  },

  addCommands() {
    return {
      linkRecognized:
        (from, to) =>
        ({ state, tr, dispatch }) => {
          const hit = recognitionKey.getState(state)?.hits.find((item) => item.from === from && item.to === to);
          if (!hit) {
            return false;
          }
          if (dispatch) {
            const text = textFor(state.doc.textBetween(from, to), hit.label);
            const node = state.schema.nodes.entityMention.create({ id: hit.entityId, label: hit.label, text, entityType: hit.type, refType: 'entity' });
            tr.replaceWith(from, to, node);
          }
          return true;
        },
      linkAllRecognized:
        () =>
        ({ state, tr, dispatch }) => {
          const hits = recognitionKey.getState(state)?.hits ?? [];
          if (hits.length === 0) {
            return false;
          }
          if (dispatch) {
            // Replace from the end so earlier positions stay valid.
            [...hits]
              .sort((left, right) => right.from - left.from)
              .forEach((hit) => {
                const text = textFor(state.doc.textBetween(hit.from, hit.to), hit.label);
                const node = state.schema.nodes.entityMention.create({ id: hit.entityId, label: hit.label, text, entityType: hit.type, refType: 'entity' });
                tr.replaceWith(hit.from, hit.to, node);
              });
          }
          return true;
        },
      linkNextRecognized:
        () =>
        ({ state, commands }) => {
          const names = (recognitionKey.getState(state)?.hits ?? []).map((hit) => ({ kind: 'name' as const, from: hit.from, to: hit.to }));
          const amounts = (quantityRecognitionKey.getState(state)?.hits ?? []).map((hit) => ({ kind: 'amount' as const, from: hit.from, to: hit.to }));
          const all = [...names, ...amounts].sort((left, right) => left.from - right.from);
          if (all.length === 0) {
            return false;
          }
          const caret = state.selection.from;
          const next = all.find((hit) => hit.from >= caret) ?? all[0];
          const linked = next.kind === 'name' ? commands.linkRecognized(next.from, next.to) : commands.convertQuantity(next.from, next.to);
          if (linked) {
            // The token is one position wide; continue after it.
            commands.setTextSelection(next.from + 1);
          }
          return linked;
        },
      useStandardSpelling:
        (entityId) =>
        ({ state, tr, dispatch }) => {
          let found = false;
          state.doc.descendants((node, pos) => {
            if (node.type.name !== 'entityMention' || (entityId && node.attrs.id !== entityId) || !hasOtherSpelling(node.attrs)) {
              return;
            }
            found = true;
            if (dispatch) {
              tr.setNodeMarkup(pos, undefined, { ...node.attrs, label: standardLabel(node.attrs), text: null });
            }
          });
          return found;
        },
      refreshRecognition:
        () =>
        ({ editor }) => {
          void fetchEntityLabels().then((entities) => {
            primeEntityTypes(entities);
            editor.view.dispatch(editor.state.tr.setMeta(recognitionKey, { matcher: buildMatcher(entities) }));
          });
          return true;
        }
    };
  }
});
