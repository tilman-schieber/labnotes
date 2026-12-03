import { writtenText } from './tokenText.ts';
import type { JSONContent } from '@tiptap/core';

export type NotebookDocumentKind = 'group' | 'project' | 'experiment';

type TemplateDefinition = {
  defaultTitle: string;
  nodes: JSONContent[];
};

const TEMPLATE_DEFINITIONS: Record<NotebookDocumentKind, TemplateDefinition> = {
  group: {
    defaultTitle: 'Untitled Group',
    nodes: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Untitled Group' }] }]
  },
  project: {
    defaultTitle: 'Untitled Project',
    nodes: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Untitled Project' }] }]
  },
  experiment: {
    defaultTitle: 'Untitled Experiment',
    nodes: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Untitled Experiment' }] }, { type: 'paragraph' }]
  }
};

// Group and project pages are a fixed shape: an h1 and nothing else. Everything that adds
// blocks on its own has to ask first, or it fights normalizeTemplateDocument transaction for
// transaction and hangs the editor.
export function allowsFreeContent(kind: NotebookDocumentKind): boolean {
  return kind === 'experiment';
}

function cloneNode(node: JSONContent): JSONContent {
  return JSON.parse(JSON.stringify(node)) as JSONContent;
}

function collectText(content: JSONContent | null | undefined): string {
  if (!content) {
    return '';
  }

  if (typeof content.text === 'string') {
    return content.text;
  }

  // Inline tokens have no text node; spell them out as server/lib/text.mjs does, or a title like
  // "Aspirin from salicylic acid" would shrink to "from" once its names are linked.
  const attrs = content.attrs ?? {};
  switch (content.type) {
    case 'entityMention':
      return writtenText(attrs);
    case 'userMention':
      return String(attrs.label ?? '');
    case 'quantity':
      return `${attrs.value ?? ''} ${attrs.unit ?? ''}`.trim();
    case 'blank':
      return String(attrs.label ?? '');
    case 'inlineMath':
      return String(attrs.latex ?? '');
    default:
      break;
  }

  if (!Array.isArray(content.content)) {
    return '';
  }

  return content.content.map((node) => collectText(node)).join('');
}

function getHeadingLevel(node: JSONContent | null | undefined): number | null {
  if (!node || node.type !== 'heading') {
    return null;
  }

  const level = Number(node.attrs?.level);
  return Number.isFinite(level) ? level : 1;
}

function hasSameTopLevelShape(required: JSONContent, actual: JSONContent | undefined): boolean {
  if (!actual || required.type !== actual.type) {
    return false;
  }

  if (required.type === 'heading') {
    return getHeadingLevel(required) === getHeadingLevel(actual);
  }

  return true;
}

export function extractDocumentTitle(content: JSONContent, fallback: string): string {
  const firstNode = Array.isArray(content.content) ? content.content[0] : null;
  const isH1 = firstNode?.type === 'heading' && getHeadingLevel(firstNode) === 1;
  if (!isH1) {
    return fallback;
  }

  const title = collectText(firstNode).trim();
  return title.length > 0 ? title : fallback;
}

export function createTemplateDocument(kind: NotebookDocumentKind, title?: string): JSONContent {
  const definition = TEMPLATE_DEFINITIONS[kind];
  const fallbackTitle = title?.trim() || definition.defaultTitle;
  const nodes = definition.nodes.map((node, index) => {
    const cloned = cloneNode(node);
    if (index === 0 && cloned.type === 'heading') {
      cloned.attrs = { ...(cloned.attrs ?? {}), level: 1 };
      cloned.content = [{ type: 'text', text: fallbackTitle }];
    }
    return cloned;
  });

  return {
    type: 'doc',
    content: nodes
  };
}

export function normalizeTemplateDocument(
  kind: NotebookDocumentKind,
  content: JSONContent | null | undefined,
  fallbackTitle?: string
): JSONContent {
  const definition = TEMPLATE_DEFINITIONS[kind];
  const defaultTitle = fallbackTitle?.trim() || definition.defaultTitle;
  const inputNodes = Array.isArray(content?.content) ? content.content : [];
  const firstInputNode = inputNodes[0];
  const title = extractDocumentTitle(content ?? { type: 'doc', content: [] }, collectText(firstInputNode).trim() || defaultTitle);

  const requiredNodes = createTemplateDocument(kind, title).content ?? [];
  const strictRequiredCount = allowsFreeContent(kind) ? 1 : requiredNodes.length;
  const strictRequiredNodes = requiredNodes.slice(0, strictRequiredCount);

  const normalizedRequired = strictRequiredNodes.map((requiredNode, index) => {
    const actualNode = inputNodes[index];
    if (!hasSameTopLevelShape(requiredNode, actualNode)) {
      return cloneNode(requiredNode);
    }

    if (index === 0 && actualNode?.type === 'heading') {
      return {
        ...actualNode,
        attrs: { ...(actualNode.attrs ?? {}), level: 1 }
      };
    }

    return cloneNode(actualNode as JSONContent);
  });

  const keepTrailingNodes = allowsFreeContent(kind);
  const trailing = keepTrailingNodes ? inputNodes.slice(strictRequiredCount).map((node) => cloneNode(node)) : [];

  return {
    type: 'doc',
    content: [...normalizedRequired, ...trailing]
  };
}

// Copies `content` with its leading h1 replaced by `title` (used when instantiating a saved template).
export function withDocumentTitle(content: JSONContent, title: string): JSONContent {
  const cloned = cloneNode(content);
  const nodes = Array.isArray(cloned.content) ? cloned.content : [];
  const heading = { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: title }] };

  if (nodes[0]?.type === 'heading') {
    nodes[0] = heading;
  } else {
    nodes.unshift(heading);
  }

  return { ...cloned, type: 'doc', content: nodes };
}

export function getDefaultTitle(kind: NotebookDocumentKind): string {
  return TEMPLATE_DEFINITIONS[kind].defaultTitle;
}

// Starting from a template or a previous run: every amount becomes the plan, so the token can
// show how far the run deviated from it once the value is edited.
export function markPlannedQuantities(content: JSONContent): JSONContent {
  const visit = (node: JSONContent): JSONContent => {
    let next = node;
    if (node.type === 'quantity' && node.attrs && !node.attrs.planned) {
      next = { ...node, attrs: { ...node.attrs, planned: { value: node.attrs.value, unit: node.attrs.unit } } };
    }
    if (Array.isArray(next.content)) {
      next = { ...next, content: next.content.map(visit) };
    }
    return next;
  };
  return visit(content);
}
