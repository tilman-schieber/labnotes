import Mention, { type MentionNodeAttrs } from '@tiptap/extension-mention';
import type { Editor, Range } from '@tiptap/core';
import { createEntity, searchEntities, searchUsers } from '../../api/backend';
import { compoundTokenNodeView } from './CompoundToken';
import { canCreateDraft, exactNameAtStart, looksLikeProse } from './pickerRules.ts';
import { textFor, writtenText } from '../../documents/tokenText.ts';

export type SuggestionOption = {
  id: string;
  label: string;
  description?: string;
  refType: 'entity' | 'user';
  entityType?: string;
  // Set on the "Create ... as <type>" rows; the entity is created on selection.
  create?: boolean;
};

// Type given to entities created inline. Writing must never wait for a classification decision;
// drafts are typed later in the registry.
export const DRAFT_ENTITY_TYPE = 'unclassified';
// Long enough for a PubChem round-trip on the server, short enough to feel immediate.
const CLASSIFY_GRACE_MS = 4000;

function buildQuickCreateOptions(query: string, existing: SuggestionOption[]): SuggestionOption[] {
  const label = query.trim();
  if (!canCreateDraft(label)) {
    return [];
  }

  const hasExactMatch = existing.some((option) => option.label.trim().toLowerCase() === label.toLowerCase());
  if (hasExactMatch) {
    return [];
  }

  return [
    {
      id: '',
      label,
      description: 'Create as draft · classify later in the registry',
      refType: 'entity' as const,
      entityType: DRAFT_ENTITY_TYPE,
      create: true
    }
  ];
}

// Ids of drafts whose entity is still being created on the server. The token is inserted at
// once so typing never waits; the id is patched in when the server answers.
const PROVISIONAL_PREFIX = 'pending:';

export function isProvisionalId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(PROVISIONAL_PREFIX);
}

function replaceProvisional(editor: Editor, provisionalId: string, attrs: Partial<SuggestionOption> | null): void {
  const { doc, tr } = editor.state;
  const hits: { pos: number; node: typeof doc }[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'entityMention' && node.attrs.id === provisionalId) {
      hits.push({ pos, node });
    }
  });
  if (hits.length === 0) {
    return;
  }
  // From the end so earlier positions stay valid.
  for (const hit of hits.reverse()) {
    if (attrs) {
      tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, ...attrs });
    } else {
      tr.replaceWith(hit.pos, hit.pos + hit.node.nodeSize, editor.schema.text(String(hit.node.attrs.label ?? '')));
    }
  }
  editor.view.dispatch(tr);
}

// A quick-create row is inserted immediately under a provisional id and resolved in the
// background. Keystrokes typed during the round trip land after the token, where they belong.
function insertOption(option: SuggestionOption, props: Pick<RendererProps, 'editor' | 'command'>): void {
  if (!option.create) {
    props.command(option);
    return;
  }

  const provisionalId = `${PROVISIONAL_PREFIX}${Math.random().toString(36).slice(2, 10)}`;
  props.command({ ...option, id: provisionalId, create: false });

  createEntity(option.entityType ?? DRAFT_ENTITY_TYPE, option.label, 'draft')
    .then((entity) => {
      replaceProvisional(props.editor, provisionalId, { id: entity.id, label: entity.label, entityType: entity.type });
      // The new name should be recognised elsewhere in the text right away, and once more after
      // the background classifier has had a moment with it, so the token takes on its real type.
      window.dispatchEvent(new CustomEvent('labnotes:entities-changed'));
      window.setTimeout(() => window.dispatchEvent(new CustomEvent('labnotes:entities-changed')), CLASSIFY_GRACE_MS);
    })
    .catch(() => {
      // The registry refused: keep what was typed as plain text rather than a dangling token.
      replaceProvisional(props.editor, provisionalId, null);
    });
}

type SuggestionListState = {
  element: HTMLDivElement;
  selectedIndex: number;
  options: SuggestionOption[];
  command: (option: SuggestionOption) => void;
};

function positionElement(element: HTMLElement, editor: Editor): void {
  const { from } = editor.state.selection;
  const coords = editor.view.coordsAtPos(from);
  element.style.left = `${coords.left}px`;
  element.style.top = `${coords.bottom + 6}px`;
}

function createList(state: SuggestionListState): void {
  state.element.innerHTML = '';

  if (state.options.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mention-item mention-item-empty';
    empty.textContent = 'No matches';
    state.element.appendChild(empty);
    return;
  }

  state.options.forEach((option, index) => {
    const item = document.createElement('div');
    item.className = `mention-item${index === state.selectedIndex ? ' is-selected' : ''}${option.create ? ' mention-item-create' : ''}`;

    const label = document.createElement('div');
    label.className = 'mention-item-label';
    label.textContent = option.create ? `+ Create "${option.label}"` : option.label;

    const meta = document.createElement('div');
    meta.className = 'mention-item-meta';
    meta.textContent = option.description ?? option.refType;

    item.append(label, meta);
    item.onmousedown = (event) => {
      event.preventDefault();
      state.command(option);
    };
    state.element.appendChild(item);
  });
}

function selectOption(state: SuggestionListState): void {
  const option = state.options[state.selectedIndex];
  if (option) {
    state.command(option);
  }
}

type RendererProps = { items: SuggestionOption[]; command: (attrs: SuggestionOption) => void; editor: Editor; query: string; range: Range };

// The suggestion plugin awaits async `items()` before calling onStart/onUpdate, so a result can
// arrive after the trigger text is gone (e.g. the user kept typing). Such calls must be ignored
// or they leave a popup behind that swallows Enter/Tab.
function isStale(char: string, props: RendererProps): boolean {
  const { from } = props.editor.state.selection;
  const textBefore = props.editor.state.doc.textBetween(Math.max(0, from - 300), from, '\n', ' ');
  return !textBefore.endsWith(`${char}${props.query}`);
}

// With spaces allowed the query only ends on Enter/Tab/Escape; once it plainly reads as prose
// again (see pickerRules) and nothing real matches, the popup gets out of the way so Enter is a
// line break again and no draft is made from half a sentence.
function shouldHide(props: RendererProps): boolean {
  if (props.items.length > 0 && !props.items.every((item) => item.create)) {
    return false;
  }
  return looksLikeProse(props.query);
}

// Node a picker inserts, for the pickers that insert reference tokens.
const TOKEN_NODE: Record<string, string> = { '#': 'entityMention', '@': 'userMention' };

// The query has turned into prose ("#Brine and dried"). If it starts with a name the picker
// offered exactly, that part becomes the token and the rest stays text, so writing the name and
// carrying on works without Tab. Deferred: the suggestion plugin is mid-update here.
function linkExactName(char: string, props: RendererProps, seen: Map<string, SuggestionOption>): void {
  const nodeType = TOKEN_NODE[char];
  const match = nodeType ? exactNameAtStart(props.query, [...seen.values()]) : null;
  if (!match) {
    return;
  }
  const from = props.range.from;
  const typed = `${char}${props.query.slice(0, match.label.trim().length)}`;
  const to = from + typed.length;
  window.setTimeout(() => {
    const { editor } = props;
    if (editor.isDestroyed || to > editor.state.doc.content.size || editor.state.doc.textBetween(from, to) !== typed) {
      return;
    }
    const attrs =
      match.refType === 'user'
        ? { id: match.id, label: match.label, refType: 'user' }
        : { id: match.id, label: match.label, text: textFor(typed.slice(char.length), match.label), entityType: match.entityType ?? 'entity', refType: 'entity' };
    // A plain replace: the caret maps through it and stays where the writer is typing.
    const { state } = editor;
    editor.view.dispatch(state.tr.replaceWith(from, to, state.schema.nodes[nodeType].create(attrs)));
  }, 0);
}

export function createSuggestionRenderer(char: string) {
  let state: SuggestionListState | null = null;
  // Real (not "create") options offered during this query, for linkExactName.
  const seen = new Map<string, SuggestionOption>();
  // Escape means "leave this as text", which the automatic link must respect too.
  let dismissed = false;
  const remember = (items: SuggestionOption[]) => {
    for (const item of items) {
      if (!item.create && item.id) {
        seen.set(item.id, item);
      }
    }
  };

  return {
    onStart: (props: RendererProps) => {
      seen.clear();
      dismissed = false;
      remember(props.items);
      if (isStale(char, props) || shouldHide(props)) {
        return;
      }

      const element = document.createElement('div');
      element.className = 'mention-list';
      element.style.position = 'absolute';
      element.style.zIndex = '1000';

      state = {
        element,
        selectedIndex: 0,
        options: props.items,
        command: (option) => insertOption(option, props)
      };

      createList(state);
      positionElement(element, props.editor);
      document.body.appendChild(element);
    },
    onUpdate: (props: RendererProps) => {
      if (isStale(char, props)) {
        return;
      }
      remember(props.items);

      if (shouldHide(props)) {
        if (!dismissed) {
          linkExactName(char, props, seen);
        }
        state?.element.remove();
        state = null;
        return;
      }

      if (!state) {
        // The popup was hidden (or a stale start was skipped) and the query is useful again.
        const element = document.createElement('div');
        element.className = 'mention-list';
        element.style.position = 'absolute';
        element.style.zIndex = '1000';
        state = { element, selectedIndex: 0, options: props.items, command: (option) => insertOption(option, props) };
        createList(state);
        positionElement(element, props.editor);
        document.body.appendChild(element);
        return;
      }

      state.options = props.items;
      state.command = (option) => insertOption(option, props);
      if (state.selectedIndex >= state.options.length) {
        state.selectedIndex = 0;
      }

      createList(state);
      positionElement(state.element, props.editor);
    },
    onKeyDown: (props: { event: KeyboardEvent }) => {
      if (!state) {
        return false;
      }

      if (props.event.key === 'ArrowDown') {
        props.event.preventDefault();
        state.selectedIndex = (state.selectedIndex + 1) % Math.max(state.options.length, 1);
        createList(state);
        return true;
      }

      if (props.event.key === 'ArrowUp') {
        props.event.preventDefault();
        const max = Math.max(state.options.length, 1);
        state.selectedIndex = (state.selectedIndex - 1 + max) % max;
        createList(state);
        return true;
      }

      // Enter and Tab both accept; Escape leaves the typed text as plain prose.
      if (props.event.key === 'Enter' || props.event.key === 'Tab') {
        props.event.preventDefault();
        selectOption(state);
        return true;
      }

      if (props.event.key === 'Escape') {
        dismissed = true;
        props.event.preventDefault();
        state.element.remove();
        state = null;
        return true;
      }

      return false;
    },
    onExit: () => {
      if (!state) {
        return;
      }

      state.element.remove();
      state = null;
    }
  };
}

// What the default Mention command does, minus the trailing space when the token lands right
// before punctuation or an existing space, so "#Methanol ." cannot happen.
const PUNCTUATION_AFTER = /^[.,;:!?)\]]/;

function insertMentionNode(nodeType: string) {
  return ({ editor, range, props }: { editor: Editor; range: Range; props: MentionNodeAttrs }) => {
    const nodeAfter = editor.state.doc.resolve(range.to).nodeAfter;
    const textAfter = nodeAfter?.isText ? nodeAfter.text ?? '' : '';
    const addSpace = !(textAfter.startsWith(' ') || PUNCTUATION_AFTER.test(textAfter));
    const option = props as unknown as SuggestionOption;
    // The whole name typed in other letter case ("#methanol") stays as written; a partial query
    // ("#meth") is completed to the registry's spelling.
    const typed = editor.state.doc.textBetween(range.from + 1, range.to).trim();
    const sameName = typed.toLowerCase() === String(option.label ?? '').toLowerCase();
    const attrs =
      option.refType === 'user'
        ? { id: option.id, label: option.label, refType: 'user' }
        : { id: option.id, label: option.label, text: sameName ? textFor(typed, option.label) : null, entityType: option.entityType ?? 'entity', refType: 'entity' };
    editor
      .chain()
      .focus()
      .insertContentAt(range, [{ type: nodeType, attrs }, ...(addSpace ? [{ type: 'text', text: ' ' }] : [])])
      .run();
    window.getSelection()?.collapseToEnd();
  };
}

function makeReferenceLabel(prefix: string, node: { attrs: Record<string, unknown> }) {
  return `${prefix}${writtenText(node.attrs)}`;
}

// Every entity reference, documents included, reads as #Label; documents differ by colour.
function entityPrefix(_node: { attrs: Record<string, unknown> }) {
  return '#';
}

const EntityMention = Mention.extend({
  name: 'entityMention',

  addAttributes() {
    return {
      ...this.parent?.(),
      label: { default: null },
      // The words used in the text when they are not the label (see documents/tokenText.ts).
      text: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-text'),
        renderHTML: (attributes: Record<string, unknown>) => (attributes.text ? { 'data-text': attributes.text } : {})
      },
      entityType: { default: 'entity' },
      refType: { default: 'entity' },
      // Compound tokens can show their structure inline; toggled by clicking the token.
      inlineStructure: { default: false }
    };
  },

  addNodeView() {
    return compoundTokenNodeView;
  }
});

// `documentId` is the document being edited; it scopes the "recently used here" ranking.
export function createEntityMentionExtension(documentId: string | null) {
  return EntityMention.configure({
    HTMLAttributes: {
      class: 'mention reference-token reference-entity'
    },
    suggestion: {
      char: '#',
      allowSpaces: true,
      items: async ({ query }: { query: string }) => {
        const entities = await searchEntities(query, { documentId });
        const options = entities.map((entity) => ({
          id: entity.id,
          label: entity.label,
          description: entity.description,
          refType: 'entity' as const,
          entityType: entity.type
        }));
        return [...options, ...buildQuickCreateOptions(query, options)];
      },
      command: insertMentionNode('entityMention'),
      render: () => createSuggestionRenderer('#')
    },
    renderLabel({ node }) {
      return makeReferenceLabel(entityPrefix(node), node);
    }
  });
}

export const UserMentionExtension = Mention.extend({
  name: 'userMention',

  addAttributes() {
    return {
      ...this.parent?.(),
      label: { default: null },
      refType: { default: 'user' }
    };
  }
}).configure({
  HTMLAttributes: {
    class: 'mention reference-token reference-user'
  },
  suggestion: {
    char: '@',
    allowSpaces: true,
    items: async ({ query }: { query: string }) => {
      const users = await searchUsers(query);
      return users.map((user) => ({
        id: user.id,
        label: user.label,
        description: user.email ?? user.status,
        refType: 'user' as const
      }));
    },
    command: insertMentionNode('userMention'),
    render: () => createSuggestionRenderer('@')
  },
  renderLabel({ node }) {
    return makeReferenceLabel('@', node);
  }
});
