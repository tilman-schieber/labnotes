// An entity token carries the registry label (`label`) and, when the writer used other words for
// it ("methanol", "MeOH" for Methanol), those words (`text`). The prose shows what was written;
// the label stays the entity's standard spelling, which the editor offers to switch to.
type TokenAttrs = { label?: unknown; text?: unknown; id?: unknown } | null | undefined;

export function standardLabel(attrs: TokenAttrs): string {
  return typeof attrs?.label === 'string' && attrs.label ? attrs.label : String(attrs?.id ?? '');
}

export function writtenText(attrs: TokenAttrs): string {
  return typeof attrs?.text === 'string' && attrs.text.trim() ? attrs.text : standardLabel(attrs);
}

export function hasOtherSpelling(attrs: TokenAttrs): boolean {
  return writtenText(attrs) !== standardLabel(attrs);
}

// What to store as `text` for words that were written for an entity: nothing when they already
// are the standard spelling.
export function textFor(written: string, label: string): string | null {
  const trimmed = written.trim();
  return trimmed && trimmed !== label ? trimmed : null;
}
