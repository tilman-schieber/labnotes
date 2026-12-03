import { useMemo } from 'react';
import { ATTRIBUTE_SCHEMA, MANAGED_KEYS, type AttributeField } from './attributeSchema';

type Props = {
  type: string;
  attributes: Record<string, unknown>;
  onChange: (attributes: Record<string, unknown>) => void;
  disabled?: boolean;
  // Where the keys without a field can be edited; the registry has a JSON editor below the
  // fields, the token popover does not.
  extraKeysHint?: string;
};

function fieldValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function parseField(field: AttributeField, text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  if (field.kind === 'number') {
    const number = Number(trimmed);
    return Number.isFinite(number) ? number : undefined;
  }
  if (field.kind === 'boolean') {
    return trimmed === 'true' ? true : trimmed === 'false' ? false : undefined;
  }
  return trimmed;
}

// Structured inputs for the known attributes of a type; other keys are left for the JSON editor.
export default function AttributeFields({ type, attributes, onChange, disabled, extraKeysHint = 'are editable in the JSON below' }: Props) {
  const fields = ATTRIBUTE_SCHEMA[type] ?? [];
  const extraKeys = useMemo(
    () => Object.keys(attributes).filter((key) => !fields.some((field) => field.key === key) && !MANAGED_KEYS.has(key)),
    [attributes, fields]
  );

  if (fields.length === 0) {
    return null;
  }

  const update = (field: AttributeField, text: string) => {
    const next = { ...attributes };
    const value = parseField(field, text);
    if (value === undefined) {
      delete next[field.key];
    } else {
      next[field.key] = value;
    }
    onChange(next);
  };

  return (
    <div className="attribute-fields">
      {fields.map((field) => (
        <label key={field.key}>
          {field.label}
          {field.kind === 'boolean' ? (
            <select value={fieldValue(attributes[field.key])} disabled={disabled} onChange={(event) => update(field, event.target.value)}>
              <option value="">—</option>
              <option value="true">yes</option>
              <option value="false">no</option>
            </select>
          ) : (
            <input
              type={field.kind === 'date' ? 'date' : field.kind === 'number' ? 'number' : 'text'}
              step={field.kind === 'number' ? 'any' : undefined}
              value={fieldValue(attributes[field.key])}
              placeholder={field.placeholder}
              disabled={disabled}
              onChange={(event) => update(field, event.target.value)}
            />
          )}
        </label>
      ))}
      {extraKeys.length > 0 && <div className="entity-muted attribute-extra">Other keys ({extraKeys.join(', ')}) {extraKeysHint}.</div>}
    </div>
  );
}
