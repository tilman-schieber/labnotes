import { writtenText } from '../../src/documents/tokenText.ts';
import { describeEntry } from '../../src/chemistry/analytics.ts';
import { describeConditions } from '../../src/chemistry/conditions.ts';
import { parseScheme, schemeFromComponents } from '../../src/chemistry/scheme.ts';
import { computeReaction } from '../../src/chemistry/reaction.ts';
import { EMPTY_WELL, PLATE_FORMATS, formatValue, groupStats, plateLayout, rowLabel, summarizeNotes, valueRange, wellId } from '../../src/plates/plate.ts';
import { formatQuantity } from '../../src/units/quantity.ts';

// Characters that start Typst markup or code when they appear in plain text.
const SPECIAL = /[\\#*_$@<>\[\]`~]/g;
const LINE_START = /^([=\-+/])/;

export function escapeText(text) {
  return String(text)
    .replace(SPECIAL, (char) => `\\${char}`)
    .replace(/\/(?=[/*])/g, '\\/')
    .replace(LINE_START, '\\$1');
}

function escapeString(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const MHCHEM_ARROWS = {
  '->': '\\rightarrow',
  '<-': '\\leftarrow',
  '<=>': '\\rightleftharpoons',
  '<->': '\\leftrightarrow',
  '<=>>': '\\rightleftharpoons',
  '<<=>': '\\rightleftharpoons'
};

// One mhchem species like "2H2O", "SO4^2-", "Ca^2+ (aq)" -> plain LaTeX.
function mhchemSpecies(token) {
  const coefficient = /^(\d+(?:\.\d+)?)(?=[A-Z(\[])/.exec(token);
  let rest = coefficient ? token.slice(coefficient[1].length) : token;

  let charge = '';
  const chargeMatch = /\^(\{[^}]*\}|\d*[+-])$/.exec(rest);
  if (chargeMatch) {
    charge = `^{${chargeMatch[1].replace(/^\{|\}$/g, '')}}`;
    rest = rest.slice(0, -chargeMatch[0].length);
  }

  const body = rest
    .replace(/\((aq|s|l|g)\)/g, '\\,(\\mathrm{$1})')
    .replace(/(?<=[A-Za-z)\]])(\d+)/g, '_{$1}');

  return `${coefficient ? coefficient[1] : ''}\\mathrm{${body}}${charge}`;
}

function mhchemToLatex(expression) {
  return expression
    .trim()
    .split(/\s+/)
    .map((token) => MHCHEM_ARROWS[token] ?? (token === '+' ? '+' : mhchemSpecies(token)))
    .join(' ');
}

// mitex has no mhchem: rewrite \ce{...} into plain LaTeX it understands.
export function convertMhchem(latex) {
  let result = '';
  let index = 0;
  const source = String(latex);

  while (index < source.length) {
    const start = source.indexOf('\\ce{', index);
    if (start === -1) {
      result += source.slice(index);
      break;
    }

    result += source.slice(index, start);
    let depth = 0;
    let end = start + 3;
    for (; end < source.length; end += 1) {
      if (source[end] === '{') depth += 1;
      if (source[end] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }

    result += mhchemToLatex(source.slice(start + 4, end));
    index = end + 1;
  }

  return result;
}

function applyMarks(text, marks = []) {
  let result = text;
  for (const mark of marks) {
    switch (mark.type) {
      case 'bold':
        result = `*${result}*`;
        break;
      case 'italic':
        result = `_${result}_`;
        break;
      case 'strike':
        result = `#strike[${result}]`;
        break;
      case 'code':
        result = `#raw("${escapeString(text)}")`;
        break;
      case 'link':
        result = `#link("${escapeString(mark.attrs?.href ?? '')}")[${result}]`;
        break;
      default:
        break;
    }
  }
  return result;
}

function statusLabel(status) {
  return status ? status.replace('_', ' ') : null;
}

export const TYPST_PREAMBLE = `#import "@preview/mitex:0.2.7": mi, mitex
#set page(margin: 2cm, numbering: "1")
#set text(font: "Libertinus Serif", size: 10.5pt)
#set heading(numbering: none)
#show heading.where(level: 1): set text(size: 18pt)
#show table: set text(size: 9pt)`;

// Converts TipTap JSON to Typst markup. `assets` collects compound SVGs (file name -> svg text)
// that the caller must write next to the .typ file before compiling.
// `resolveImage(src)` maps an image node's src to an asset file name (registered in `assets` by
// the caller) or null to skip it.
export function documentToTypst(document, options = {}) {
  return `${TYPST_PREAMBLE}\n\n${renderDocumentBody(document, options)}\n`;
}

// Header lines plus body, without the preamble, so a document can also be a book chapter.
// `headingOffset` pushes the document's own headings down; `skipTitle` drops a leading level-1
// heading (the chapter heading replaces it).
export function renderDocumentBody(
  document,
  { path = [], entities = new Map(), molecules = new Map(), revision = null, assets = new Map(), resolveImage = () => null, headingOffset = 0, skipTitle = false } = {}
) {
  // Molecule drawings for reaction schemes, one asset per distinct SMILES.
  const moleculeFiles = new Map();
  const moleculeImage = (smiles) => {
    const svg = molecules.get(smiles);
    if (!svg) {
      return `#text(size: 7pt)[#raw("${escapeString(smiles)}")]`;
    }
    let file = moleculeFiles.get(smiles);
    if (!file) {
      file = `scheme-${moleculeFiles.size + 1}-${assets.size}.svg`;
      moleculeFiles.set(smiles, file);
      assets.set(file, svg);
    }
    return `#box(image("${file}", height: 4.2em))`;
  };

  // Reactants → products, conditions above the arrow, reagents and catalysts below it.
  const scheme = (node, components, conditions) => {
    const parts = parseScheme(node.attrs?.scheme ?? schemeFromComponents(components));
    if (!parts) {
      return '';
    }
    const labelFor = (smiles) => (node.attrs?.scheme ? '' : components.find((component) => component.smiles === smiles)?.label ?? '');
    const side = (list) =>
      list
        .map((smiles) => {
          const label = labelFor(smiles);
          return `stack(dir: ttb, spacing: 3pt, [${moleculeImage(smiles)}], ${label ? `text(size: 7pt, fill: luma(90))[${escapeText(label)}]` : '[]'})`;
        })
        .join(', align(horizon, text(size: 12pt)[+]), ');
    const agents = parts.agents.map((smiles) => labelFor(smiles) || smiles).map(escapeText).join(', ');
    const arrow = `align(horizon, stack(dir: ttb, spacing: 3pt, text(size: 7pt, fill: luma(90))[${escapeText(conditions)}], [#h(3em) $arrow.r.long$ #h(3em)], text(size: 7pt, fill: luma(90))[${agents}]))`;
    const cells = [side(parts.reactants), arrow, side(parts.products)].filter((cell) => cell.length > 0);
    return `#align(center)[#stack(dir: ltr, spacing: 8pt, ${cells.join(', ')})]\n`;
  };
  const structureImage = (entityId, height) => {
    const entity = entities.get(entityId);
    if (!entity?.svg) {
      return '';
    }
    const file = `structure-${entityId}.svg`;
    assets.set(file, entity.svg);
    return `#box(image("${file}", height: ${height}))`;
  };

  const inline = (nodes = []) => nodes.map(inlineNode).join('');

  const inlineNode = (node) => {
    switch (node.type) {
      case 'text':
        return applyMarks(escapeText(node.text ?? ''), node.marks);
      case 'hardBreak':
        return ' \\\n';
      case 'entityMention': {
        const isDocument = node.attrs?.entityType === 'document';
        const label = escapeText(`#${writtenText(node.attrs)}`);
        const image = node.attrs?.inlineStructure ? ` ${structureImage(node.attrs.id, '2.4em')}` : '';
        return `#box(fill: rgb("${isDocument ? '#e0e7ff' : '#dcfce7'}"), inset: (x: 3pt, y: 1pt), radius: 2pt)[${label}]${image}`;
      }
      case 'timestamp': {
        const at = String(node.attrs?.at ?? '');
        const date = new Date(at);
        const time = Number.isNaN(date.getTime()) ? at : `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
        return `#box(fill: luma(240), inset: (x: 3pt, y: 1pt), radius: 2pt)[#text(font: "DejaVu Sans Mono", size: 0.85em)[${escapeText(time)}]]`;
      }
      case 'userMention':
        return `#box(fill: rgb("#ede9fe"), inset: (x: 3pt, y: 1pt), radius: 2pt)[${escapeText(`@${node.attrs?.label ?? ''}`)}]`;
      case 'quantity': {
        const actual = { value: Number(node.attrs?.value ?? 0), unit: String(node.attrs?.unit ?? '') };
        const planned = node.attrs?.planned;
        const deviates = planned && (Number(planned.value) !== actual.value || String(planned.unit) !== actual.unit);
        const plan = deviates ? ` #text(size: 7pt, fill: luma(110))[(planned ${escapeText(formatQuantity({ value: Number(planned.value), unit: String(planned.unit) }))})]` : '';
        return `#box(fill: rgb("#fef3c7"), inset: (x: 3pt, y: 1pt), radius: 2pt)[${escapeText(formatQuantity(actual))}]${plan}`;
      }
      case 'blank':
        return `#box(stroke: (bottom: 0.6pt + luma(120)), inset: (x: 8pt, y: 1pt))[#text(fill: luma(140), size: 0.85em)[${escapeText(String(node.attrs?.label ?? ''))}]]`;
      case 'inlineMath':
        return `#mi("${escapeString(convertMhchem(node.attrs?.latex ?? ''))}")`;
      default:
        return inline(node.content);
    }
  };

  const listItems = (nodes = [], marker) =>
    nodes
      .map((item) => {
        const body = blocks(item.content ?? [], '  ').trim();
        const prefix = item.type === 'taskItem' ? `${marker} ${item.attrs?.checked ? '☑' : '☐'} ` : `${marker} `;
        return `${prefix}${body}`;
      })
      .join('\n');

  const table = (node) => {
    const rows = (node.content ?? []).filter((row) => row.type === 'tableRow');
    const columns = Math.max(...rows.map((row) => (row.content ?? []).length), 1);
    const cells = rows.flatMap((row) =>
      (row.content ?? []).map((cell) => {
        const body = blocks(cell.content ?? [], '').trim();
        return cell.type === 'tableHeader' ? `[*${body}*]` : `[${body}]`;
      })
    );
    return `#table(columns: ${columns}, stroke: 0.5pt + luma(180),\n  ${cells.join(', ')}\n)`;
  };

  const reaction = (node) => {
    const components = Array.isArray(node.attrs?.components) ? node.attrs.components : [];
    const summary = computeReaction(components);
    const title = node.attrs?.title ? escapeText(node.attrs.title) : 'Reaction';
    const conditions = describeConditions(node.attrs?.conditions ?? null);
    const schemeBlock = scheme(node, summary.components, conditions);
    const header = ['Role', 'Compound', 'MW', 'Equiv', 'mmol', 'Mass', 'Volume', 'Yield'].map((cell) => `[*${cell}*]`);
    // Every cell is escaped exactly once here; the structure image is appended afterwards as markup.
    const rows = summary.components.map((component) => {
      const structure = component.entityId ? structureImage(component.entityId, '2.6em') : '';
      const batch = component.batchCode ? ` #text(size: 8pt, fill: luma(90))[${escapeText(component.batchCode)}]` : '';
      const label = `${escapeText(component.label || '—')}${component.isLimiting ? ' (lim.)' : ''}${batch}${structure ? ` ${structure}` : ''}`;
      const mass = component.role === 'product'
        ? component.theoreticalMass ? `theor. ${formatQuantity(component.theoreticalMass)}` : '—'
        : component.mass ? formatQuantity(component.mass) : component.computedMass ? `need ${formatQuantity(component.computedMass)}` : '—';
      const yieldCell = component.role === 'product'
        ? `${component.actualMass ? formatQuantity(component.actualMass) : ''}${component.yieldPercent !== null ? ` (${component.yieldPercent}%)` : ''}` || '—'
        : '';
      return [
        escapeText(component.role),
        label,
        escapeText(component.molecularWeight ?? '—'),
        escapeText(component.computedEquivalents ?? component.equivalents ?? '—'),
        escapeText(component.amountMmol ?? '—'),
        escapeText(mass),
        escapeText(component.volume ? formatQuantity(component.volume) : ''),
        escapeText(yieldCell)
      ].map((cell) => `[${cell}]`);
    });
    // Hazards of the linked compounds, one line each, so the printed page carries the warning.
    const hazardLines = summary.components
      .map((component) => (component.entityId ? { label: component.label, ghs: entities.get(component.entityId)?.ghs } : null))
      .filter((item) => item?.ghs && (item.ghs.hStatements?.length > 0 || item.ghs.signalWord))
      .map((item) => {
        const codes = (item.ghs.hStatements ?? []).map((statement) => statement.code).join(' ');
        const parts = [item.ghs.signalWord, (item.ghs.pictograms ?? []).join(' '), codes].filter(Boolean).join(' · ');
        return `- *${escapeText(item.label)}*: ${escapeText(parts)}`;
      });
    const hazards = hazardLines.length > 0 ? `\n  #text(size: 8pt, fill: luma(60))[*Hazards* \\\n${hazardLines.join(' \\\n')}]` : '';
    return `#block(stroke: 0.5pt + luma(180), inset: 6pt, radius: 3pt, width: 100%)[
  *${title}*${conditions ? ` #h(1em) #text(size: 8.5pt, fill: luma(90))[${escapeText(conditions)}]` : ''}
  ${schemeBlock}#table(columns: 8, stroke: none, inset: 3pt,
    ${[...header, ...rows.flat()].join(', ')}
  )${hazards}
]`;
  };

  // A microplate: the wells as coloured circles (a heat map when values were recorded), the
  // legend with counts and means underneath.
  const plate = (node) => {
    const format = PLATE_FORMATS.includes(Number(node.attrs?.format)) ? Number(node.attrs.format) : 96;
    const { rows, cols } = plateLayout(format);
    const groups = Array.isArray(node.attrs?.groups) ? node.attrs.groups : [];
    const wells = node.attrs?.wells && typeof node.attrs.wells === 'object' ? node.attrs.wells : {};
    const attrs = { title: '', format, groups, wells, measure: String(node.attrs?.measure ?? '') };
    const range = valueRange(attrs);
    const groupById = new Map(groups.map((group) => [group.id, group]));
    const colour = (hex) => (/^#[0-9a-f]{6}$/i.test(hex) ? hex : '#94a3b8');
    const heatFill = (value) => {
      const span = range.max - range.min;
      const t = span > 0 ? (value - range.min) / span : 1;
      // Same ramp as the editor: pale yellow to orange-red.
      const hue = 38 - t * 26;
      const light = 96 - t * 44;
      return `color.hsl(${hue.toFixed(1)}deg, 92%, ${light.toFixed(1)}%)`;
    };
    const size = format >= 384 ? '0.28cm' : format >= 96 ? '0.56cm' : format >= 48 ? '0.68cm' : '0.9cm';
    const header = ['[]', ...Array.from({ length: cols }, (_, col) => `[#text(size: 7pt, fill: luma(110))[${col + 1}]]`)];
    const body = [];
    for (let row = 0; row < rows; row += 1) {
      body.push(`[#text(size: 7pt, fill: luma(110))[${rowLabel(row)}]]`);
      for (let col = 0; col < cols; col += 1) {
        const well = wells[wellId(row, col)] ?? EMPTY_WELL;
        const group = well.group ? groupById.get(well.group) : null;
        const hasValue = typeof well.value === 'number' && range;
        const fill = hasValue ? heatFill(well.value) : group ? `rgb("${colour(group.color)}")` : 'white';
        const stroke = group ? `${hasValue ? '1.5pt' : '0.5pt'} + rgb("${colour(group.color)}")` : '0.5pt + luma(170)';
        const label = hasValue && format < 384 ? `#text(size: ${format >= 96 ? '6pt' : '7.5pt'}, weight: "semibold")[${escapeText(formatValue(well.value))}]` : '';
        body.push(`[#circle(radius: ${size} / 2, fill: ${fill}, stroke: ${stroke}, inset: 0pt)[#align(center + horizon)[${label}]]]`);
      }
    }
    const title = node.attrs?.title ? escapeText(node.attrs.title) : `${format}-well plate`;
    const measure = attrs.measure ? escapeText(attrs.measure) : '';
    const legend = groups.map((group) => {
      const stats = groupStats(attrs, group.id);
      const mean = stats.measured > 0 && stats.mean !== null ? ` · ${formatValue(stats.mean)}${stats.sd !== null ? ` ± ${formatValue(stats.sd)}` : ''}${measure ? ` ${measure}` : ''}` : '';
      return `#box(baseline: 1pt)[#circle(radius: 3pt, fill: rgb("${colour(group.color)}"))] ${escapeText(group.label || 'unnamed')} #text(size: 8pt, fill: luma(90))[(${stats.count} ${stats.count === 1 ? 'well' : 'wells'}${escapeText(mean)})]`;
    });
    const noteSummary = summarizeNotes(attrs);
    const notes = [
      ...noteSummary.columns.map((item) => `col ${item.index + 1}: ${escapeText(item.note)}`),
      ...noteSummary.rows.map((item) => `row ${rowLabel(item.index)}: ${escapeText(item.note)}`),
      ...noteSummary.wells.map((item) => `${escapeText(item.id)}: ${escapeText(item.note)}`)
    ];
    const footer = [
      ...legend,
      range && measure ? `#text(size: 8pt, fill: luma(90))[${measure}: ${escapeText(formatValue(range.min))} – ${escapeText(formatValue(range.max))}]` : '',
      notes.length > 0 ? `#text(size: 8pt, fill: luma(90))[${notes.join(' · ')}]` : ''
    ].filter(Boolean);
    return `#block(stroke: 0.5pt + luma(180), inset: 6pt, radius: 3pt, width: 100%, breakable: false)[
  *${title}*
  #align(center)[#table(columns: ${cols + 1}, stroke: none, inset: 1.2pt, align: center + horizon,
    ${[...header, ...body].join(', ')}
  )]
  ${footer.join(' \\\n  ')}
]`;
  };

  // A results table: samples down, measures across, units in the header.
  const results = (node) => {
    const columns = Array.isArray(node.attrs?.columns) ? node.attrs.columns : [];
    const rows = Array.isArray(node.attrs?.rows) ? node.attrs.rows : [];
    if (columns.length === 0) {
      return '';
    }
    const title = node.attrs?.title ? escapeText(node.attrs.title) : 'Results';
    const header = ['[*Sample*]', ...columns.map((column) => `[*${escapeText(column.label || '—')}*${column.unit ? ` #text(size: 7pt, fill: luma(90))[(${escapeText(column.unit)})]` : ''}]`), '[*Note*]'];
    const body = rows.flatMap((row) => [
      `[${escapeText(row.label || '—')}]`,
      ...columns.map((column) => `[${typeof row.values?.[column.id] === 'number' ? escapeText(String(row.values[column.id])) : ''}]`),
      `[#text(size: 8pt, fill: luma(90))[${escapeText(row.note ?? '')}]]`
    ]);
    return `#block(stroke: 0.5pt + luma(180), inset: 6pt, radius: 3pt, width: 100%)[
  *${title}*
  #table(columns: ${columns.length + 2}, stroke: none, inset: 3pt,
    ${[...header, ...body].join(', ')}
  )
]`;
  };

  const blocks = (nodes = [], indent = '') =>
    nodes
      .map((node) => {
        switch (node.type) {
          case 'heading':
            return `${'='.repeat(Math.min(6, Number(node.attrs?.level ?? 1) + headingOffset))} ${inline(node.content)}`;
          case 'paragraph':
            return inline(node.content);
          case 'bulletList':
            return listItems(node.content, '-');
          case 'orderedList':
            return listItems(node.content, '+');
          case 'taskList':
            return listItems(node.content, '-');
          case 'blockquote':
            return `#quote(block: true)[${blocks(node.content, '').trim()}]`;
          case 'codeBlock':
            return `#raw(block: true, "${escapeString(inline(node.content))}")`;
          case 'horizontalRule':
            return '#line(length: 100%)';
          case 'blockMath':
            return `#mitex("${escapeString(convertMhchem(node.attrs?.latex ?? ''))}")`;
          case 'table':
            return table(node);
          case 'reaction':
            return reaction(node);
          case 'plate':
            return plate(node);
          case 'results':
            return results(node);
          case 'analytics': {
            const entries = Array.isArray(node.attrs?.entries) ? node.attrs.entries : [];
            const title = node.attrs?.batchCode ? `Analytics · ${escapeText(node.attrs.batchCode)}` : 'Analytics';
            const lines = entries.map((entry) => `- ${escapeText(describeEntry({ attachmentIds: [], result: '', ...entry }))}`).join('\n');
            return `#block(stroke: 0.5pt + luma(180), inset: 6pt, radius: 3pt, width: 100%)[\n  *${title}*\n${lines}\n]`;
          }
          case 'image': {
            const file = resolveImage(String(node.attrs?.src ?? ''));
            if (!file) {
              return '';
            }
            const caption = node.attrs?.alt ? `\n#text(size: 8pt, fill: luma(110))[${escapeText(node.attrs.alt)}]` : '';
            return `#align(center)[#image("${file}", width: 80%)${caption}]`;
          }
          default:
            return inline(node.content);
        }
      })
      .filter((chunk) => chunk.trim().length > 0)
      .map((chunk) => chunk.split('\n').map((line) => `${indent}${line}`).join('\n'))
      .join('\n\n');

  const metadata = document.metadata ?? {};
  const headerLines = [
    path.length > 0 ? escapeText(path.join(' › ')) : null,
    [statusLabel(metadata.status), metadata.date, ...(metadata.tags ?? []).map((tag) => `#${tag}`)].filter(Boolean).map(escapeText).join(' · ') || null,
    revision
      ? `Revision ${revision.revision}${
          revision.signedAt
            ? ` — signed by ${escapeText(revision.signedByName ?? revision.signedBy)} on ${new Date(revision.signedAt).toISOString().slice(0, 10)}${
                revision.chainHash ? ` · chain #raw("${String(revision.chainHash).slice(0, 16)}")` : ''
              }`
            : ''
        }`
      : null
  ].filter(Boolean);

  const content = document.content?.content ?? [];
  const bodyNodes = skipTitle && content[0]?.type === 'heading' && Number(content[0].attrs?.level ?? 1) === 1 ? content.slice(1) : content;
  const body = blocks(bodyNodes);

  return `${headerLines.length > 0 ? `#text(size: 9pt, fill: luma(90))[${headerLines.join(' \\\n')}]\n#v(4pt)\n#line(length: 100%, stroke: 0.5pt + luma(180))\n` : ''}
${body}`;
}

// A whole project (or group) as one book: title page, contents, one chapter per document,
// an index of the entities used, and structure pages for the compounds.
// `chapters` are pre-rendered bodies: { title, level, body }. `index` rows are
// { label, type, uses: string[] }; `structures` are { label, file, meta }.
export function projectToTypst({ title, path = [], subtitle = null, chapters = [], index = [], structures = [] }) {
  const chapterBlocks = chapters.map(
    (chapter) => `#pagebreak(weak: true)\n${'='.repeat(chapter.level)} ${escapeText(chapter.title)}\n\n${chapter.body}`
  );

  const indexTable =
    index.length > 0
      ? `#pagebreak(weak: true)\n= Index of entities\n\n#table(columns: (1.4fr, 0.7fr, 3fr), stroke: 0.5pt + luma(180),\n  [*Entity*], [*Type*], [*Used in*],\n  ${index
          .map((row) => `[${escapeText(row.label)}], [${escapeText(row.type)}], [${row.uses.map(escapeText).join(' \\\n')}]`)
          .join(',\n  ')}\n)`
      : '';

  const structureGrid =
    structures.length > 0
      ? `#pagebreak(weak: true)\n= Structures\n\n#grid(columns: 3, gutter: 14pt,\n  ${structures
          .map(
            (item) =>
              `[#align(center)[#image("${item.file}", width: 90%) \\\n *${escapeText(item.label)}* \\\n #text(size: 8pt, fill: luma(90))[${escapeText(item.meta)}]]]`
          )
          .join(',\n  ')}\n)`
      : '';

  return `${TYPST_PREAMBLE}

#align(center + horizon)[
  #text(size: 26pt, weight: "bold")[${escapeText(title)}]
  ${path.length > 0 ? `\\\n #text(size: 11pt, fill: luma(90))[${escapeText(path.join(' › '))}]` : ''}
  ${subtitle ? `\\\n #text(size: 11pt, fill: luma(90))[${escapeText(subtitle)}]` : ''}
]

#pagebreak()
#outline(title: [Contents], depth: 2)

${chapterBlocks.join('\n\n')}

${indexTable}

${structureGrid}
`;
}
