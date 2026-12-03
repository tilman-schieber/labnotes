import { useEffect, useState } from 'react';
import {
  RELATION_PREDICATES,
  addEntityAlias,
  addEntityRelation,
  deleteEntityAlias,
  deleteEntityRelation,
  fetchEntity,
  fetchEntityGraph,
  mergeEntities,
  searchEntities,
  updateEntity,
  type BackendEntityDetail,
  type BackendEntityGraph,
  type BackendEntityListItem,
  type BackendEntitySearchResult,
  type EntityUpdate
} from '../api/backend';
import { isCompoundAttributes } from '../chemistry/molecule';
import AttributeFields from './AttributeFields';
import { expiryState } from './attributeSchema';
import BatchList from './BatchList';
import BatchPanel from './BatchPanel';
import { typeLabel } from './typeCatalog';
import { code128Svg, newBarcode } from './code128';
import CompoundPanel from './CompoundPanel';
import { stockState, usageTimeline } from './stock';
import { confirmDialog } from '../ui/dialogs';
import { formatQuantity } from '../units/quantity';

function parseAttributesText(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = text.trim() ? JSON.parse(text) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Debounced entity search used by the relation and merge pickers.
function useEntityPicker(queryText: string, excludeId: string, excludeDocuments: boolean) {
  const [results, setResults] = useState<BackendEntitySearchResult[]>([]);

  useEffect(() => {
    const trimmed = queryText.trim();
    if (!trimmed) {
      setResults([]);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      searchEntities(trimmed)
        .then((items) => {
          if (!cancelled) {
            setResults(items.filter((item) => item.id !== excludeId && (!excludeDocuments || !item.documentId)));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setResults([]);
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [queryText, excludeId, excludeDocuments]);

  return results;
}

type Props = {
  entityId: string;
  types: string[];
  onChanged: () => void;
  onOpenDocument: (documentId: string) => void;
  // Navigate to another entity (graph neighbours).
  onOpenEntity: (entityId: string) => void;
  // Called with the surviving entity id after this entity was merged away.
  onMerged: (targetId: string) => void;
};

const STATUSES = ['draft', 'verified', 'archived'];

type FormState = {
  label: string;
  type: string;
  subtype: string;
  status: string;
  attributesText: string;
};

function toForm(detail: BackendEntityDetail): FormState {
  return {
    label: detail.entity.label,
    type: detail.entity.type,
    subtype: detail.entity.subtype ?? '',
    status: detail.entity.status,
    attributesText: JSON.stringify(detail.entity.attributes ?? {}, null, 2)
  };
}

export default function EntityDetail({ entityId, types, onChanged, onOpenDocument, onOpenEntity, onMerged }: Props) {
  const [detail, setDetail] = useState<BackendEntityDetail | null>(null);
  const [graph, setGraph] = useState<BackendEntityGraph | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newAlias, setNewAlias] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [mergeQuery, setMergeQuery] = useState('');
  const mergeCandidates = useEntityPicker(mergeQuery, entityId, true);
  const [isMerging, setIsMerging] = useState(false);
  const [relationPredicate, setRelationPredicate] = useState<string>(RELATION_PREDICATES[0]);
  const [relationQuery, setRelationQuery] = useState('');
  const relationCandidates = useEntityPicker(relationQuery, entityId, false);

  const load = async () => {
    try {
      const next = await fetchEntity(entityId);
      setDetail(next);
      setForm(toForm(next));
      setError(null);
      fetchEntityGraph(entityId)
        .then(setGraph)
        .catch(() => setGraph(null));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Failed to load entity');
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityId]);

  if (error && !detail) {
    return <div className="status-inline">{error}</div>;
  }

  if (!detail || !form) {
    return <div className="registry-placeholder">Loading…</div>;
  }

  // Document entities mirror the tree: label/type come from the document itself.
  const isDocument = detail.entity.documentId !== null;

  const updateField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((previous) => {
      if (!previous) {
        return previous;
      }
      const next = { ...previous, [key]: value };
      // Giving an inline draft a real type is what "classifying" means; promote it in the same step.
      if (key === 'type' && previous.type === 'unclassified' && value !== 'unclassified' && previous.status === 'draft') {
        next.status = 'verified';
      }
      return next;
    });
    setNotice(null);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();

    let attributes: Record<string, unknown>;
    try {
      const parsed: unknown = form.attributesText.trim() ? JSON.parse(form.attributesText) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Attributes must be a JSON object');
      }
      attributes = parsed as Record<string, unknown>;
    } catch (parseError) {
      setError(parseError instanceof Error ? `Attributes: ${parseError.message}` : 'Attributes must be valid JSON');
      return;
    }

    const update: EntityUpdate = {
      label: form.label.trim(),
      type: form.type,
      subtype: form.subtype.trim() || null,
      status: form.status,
      attributes
    };

    setIsSaving(true);
    try {
      await updateEntity(entityId, update);
      await load();
      onChanged();
      setNotice('Saved');
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Failed to save entity');
    } finally {
      setIsSaving(false);
    }
  };

  const handleAddAlias = async (event: React.FormEvent) => {
    event.preventDefault();
    const alias = newAlias.trim();
    if (!alias) {
      return;
    }

    try {
      await addEntityAlias(entityId, alias);
      setNewAlias('');
      await load();
    } catch (aliasError) {
      setError(aliasError instanceof Error ? aliasError.message : 'Failed to add alias');
    }
  };

  // Merges attribute changes into the stored entity without touching the other fields.
  const handleSaveAttributes = async (patch: Record<string, unknown>) => {
    const merged: Record<string, unknown> = { ...(detail.entity.attributes ?? {}) };
    Object.entries(patch).forEach(([key, value]) => {
      if (value === null || value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    });

    try {
      await updateEntity(entityId, {
        label: detail.entity.label,
        type: detail.entity.type,
        subtype: detail.entity.subtype,
        status: detail.entity.status,
        attributes: merged
      });
      await load();
      onChanged();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Failed to save attributes');
      throw saveError;
    }
  };

  const handleMerge = async (target: Pick<BackendEntitySearchResult | BackendEntityListItem, 'id' | 'label'>) => {
    const confirmed = await confirmDialog({
      title: `Merge “${detail.entity.label}” into “${target.label}”?`,
      message: `References in documents are rewritten to “${target.label}”, aliases move over, and “${detail.entity.label}” is deleted.`,
      confirmLabel: 'Merge',
      danger: true
    });
    if (!confirmed) {
      return;
    }

    setIsMerging(true);
    try {
      await mergeEntities(target.id, entityId);
      onMerged(target.id);
    } catch (mergeError) {
      setError(mergeError instanceof Error ? mergeError.message : 'Failed to merge entity');
      setIsMerging(false);
    }
  };

  const handleAddRelation = async (object: BackendEntitySearchResult) => {
    try {
      await addEntityRelation(entityId, relationPredicate, object.id);
      setRelationQuery('');
      await load();
    } catch (relationError) {
      setError(relationError instanceof Error ? relationError.message : 'Failed to add relation');
    }
  };

  const handleRemoveRelation = async (relationId: string) => {
    try {
      await deleteEntityRelation(entityId, relationId);
      await load();
    } catch (relationError) {
      setError(relationError instanceof Error ? relationError.message : 'Failed to remove relation');
    }
  };

  const handleRemoveAlias = async (aliasId: string) => {
    try {
      await deleteEntityAlias(entityId, aliasId);
      await load();
    } catch (aliasError) {
      setError(aliasError instanceof Error ? aliasError.message : 'Failed to remove alias');
    }
  };

  // Labels: a Code 128 of the barcode attribute, assigned here or typed from an existing sticker.
  const assignBarcode = async () => {
    if (!detail) {
      return;
    }
    const barcode = newBarcode(detail.entity.type);
    await updateEntity(entityId, {
      label: detail.entity.label,
      type: detail.entity.type,
      subtype: detail.entity.subtype ?? null,
      status: detail.entity.status,
      attributes: { ...(detail.entity.attributes ?? {}), barcode }
    });
    await load();
    onChanged();
  };

  const printLabel = () => {
    if (!detail) {
      return;
    }
    const barcode = String(detail.entity.attributes?.barcode ?? '');
    const popup = window.open('', '_blank', 'width=420,height=260');
    if (!popup) {
      return;
    }
    const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    popup.document.write(`<!doctype html><title>Label ${escape(barcode)}</title><style>body{font-family:system-ui,sans-serif;margin:12px}.label{display:inline-block;border:1px dashed #999;padding:8px 10px}.name{font-weight:600;font-size:13px;margin-bottom:4px}.meta{font-size:10px;color:#555}@media print{.label{border:none}}</style><div class="label"><div class="name">${escape(detail.entity.label)}</div>${code128Svg(barcode, { height: 40, module: 2 })}<div class="meta">${escape(typeLabel(detail.entity.type))} · ${escape(new Date().toISOString().slice(0, 10))}</div></div><script>window.onload=function(){window.print()}</script>`);
    popup.document.close();
  };

  return (
    <div className="entity-detail">
      <form className="entity-form" onSubmit={(event) => void handleSave(event)}>
        <label>
          Label
          <input
            type="text"
            value={form.label}
            onChange={(event) => updateField('label', event.target.value)}
            disabled={isDocument}
          />
        </label>

        <div className="entity-form-row">
          <label>
            Type
            <select value={form.type} onChange={(event) => updateField('type', event.target.value)} disabled={isDocument}>
              {Array.from(new Set([...types, form.type])).map((type) => (
                <option key={type} value={type}>
                  {typeLabel(type)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Subtype
            <input
              type="text"
              value={form.subtype}
              onChange={(event) => updateField('subtype', event.target.value)}
              disabled={isDocument}
            />
          </label>
          <label>
            Status
            <select value={form.status} onChange={(event) => updateField('status', event.target.value)}>
              {STATUSES.map((status) => (
                <option key={status} value={status}>
                  {status}
                </option>
              ))}
            </select>
          </label>
        </div>

        {(() => {
          const parsed = parseAttributesText(form.attributesText);
          const expiry = expiryState(parsed);
          return (
            <>
              {expiry && (
                <div className={`entity-expiry entity-expiry-${expiry}`}>
                  {expiry === 'expired' ? 'Expired' : 'Expires within 30 days'} ({String(parsed?.expiry)})
                </div>
              )}
              {parsed && (
                <AttributeFields
                  type={form.type}
                  attributes={parsed}
                  disabled={isDocument}
                  onChange={(next) => updateField('attributesText', JSON.stringify(next, null, 2))}
                />
              )}
            </>
          );
        })()}

        <details className="entity-json">
          <summary>Attributes as JSON</summary>
          <textarea
            rows={6}
            value={form.attributesText}
            onChange={(event) => updateField('attributesText', event.target.value)}
            spellCheck={false}
            aria-label="Attributes (JSON)"
          />
        </details>

        {(() => {
          // Everything the classifier wrote is stamped, so an automatic fill is never mistaken
          // for something a person checked.
          const auto = detail.entity.attributes?.autoClassify as
            | { via?: string | null; matched?: string; cid?: number; at?: string; result?: string }
            | undefined;
          if (!auto || auto.result !== 'classified') {
            return null;
          }
          const source =
            auto.via === 'pubchem'
              ? `PubChem${auto.cid ? ` (CID ${auto.cid})` : ''}`
              : auto.via === 'name'
                ? `the name (“${auto.matched}”)`
                : 'the classifier';
          const when = auto.at ? new Date(auto.at).toLocaleDateString() : null;
          return (
            <div className="registry-hint">
              Filled in automatically from {source}
              {when ? ` on ${when}` : ''}. Edit anything that is wrong and save; nothing you type is
              overwritten later.
            </div>
          );
        })()}

        {isDocument && (
          <div className="registry-hint">
            Mirrored from the document tree — edit the title in the notebook.{' '}
            <button type="button" className="link-button" onClick={() => onOpenDocument(detail.entity.documentId!)}>
              Open document
            </button>
          </div>
        )}

        <div className="entity-form-actions">
          <button type="submit" disabled={isSaving || !form.label.trim()}>
            {isSaving ? 'Saving…' : 'Save'}
          </button>
          {notice && <span className="entity-notice">{notice}</span>}
          {error && <span className="entity-error">{error}</span>}
        </div>
      </form>

      <div className="entity-label-bar">
        {typeof detail.entity.attributes?.barcode === 'string' && detail.entity.attributes.barcode ? (
          <>
            <span className="registry-barcode-svg" dangerouslySetInnerHTML={{ __html: code128Svg(String(detail.entity.attributes.barcode), { height: 28, module: 1.5 }) }} />
            <button type="button" className="link-button" onClick={() => printLabel()}>
              Print label
            </button>
            <span className="entity-muted">Scanning it types the code: `#` + scan finds this entry.</span>
          </>
        ) : (
          !isDocument && (
            <button type="button" className="link-button" onClick={() => void assignBarcode()}>
              Assign a barcode
            </button>
          )
        )}
      </div>

      {detail.entity.type === 'compound' && isCompoundAttributes(detail.entity.attributes) && (
        <CompoundPanel
          entityId={entityId}
          label={detail.entity.label}
          attributes={detail.entity.attributes}
          onSaveAttributes={handleSaveAttributes}
          onMergeInto={(target) => void handleMerge(target)}
        />
      )}
      {detail.entity.type === 'compound' && <BatchList compoundId={entityId} onOpenEntity={onOpenEntity} onOpenDocument={onOpenDocument} />}
      {detail.entity.type === 'batch' && <BatchPanel detail={detail} onOpenEntity={onOpenEntity} onOpenDocument={onOpenDocument} />}

      <section className="entity-section">
        <h3>Aliases</h3>
        <ul className="entity-alias-list">
          {detail.aliases.length === 0 && <li className="entity-muted">No aliases</li>}
          {detail.aliases.map((alias) => (
            <li key={alias.id}>
              <span>{alias.alias}</span>
              <span className="entity-muted">{alias.kind}</span>
              {alias.kind !== 'title' && (
                <button type="button" className="link-button" onClick={() => void handleRemoveAlias(alias.id)}>
                  remove
                </button>
              )}
            </li>
          ))}
        </ul>
        <form className="entity-alias-form" onSubmit={(event) => void handleAddAlias(event)}>
          <input
            type="text"
            placeholder="Add alias"
            value={newAlias}
            onChange={(event) => setNewAlias(event.target.value)}
          />
          <button type="submit" disabled={!newAlias.trim()}>
            Add
          </button>
        </form>
      </section>

      <section className="entity-section">
        <h3>Relations</h3>
        <ul className="entity-relation-list">
          {detail.relations.length === 0 && <li className="entity-muted">No relations</li>}
          {detail.relations.map((relation) => {
            const outgoing = relation.subjectEntityId === entityId;
            return (
              <li key={relation.id}>
                {outgoing ? (
                  <>
                    <span className="entity-predicate">{relation.predicate}</span>
                    <span>{relation.objectLabel}</span>
                    <span className="entity-muted">{relation.objectType}</span>
                  </>
                ) : (
                  <>
                    <span>{relation.subjectLabel}</span>
                    <span className="entity-predicate">{relation.predicate}</span>
                    <span className="entity-muted">this</span>
                  </>
                )}
                {relation.sourceDocumentTitle && <span className="entity-muted">from {relation.sourceDocumentTitle}</span>}
                <button type="button" className="link-button" onClick={() => void handleRemoveRelation(relation.id)}>
                  remove
                </button>
              </li>
            );
          })}
        </ul>
        <div className="entity-relation-form">
          <select value={relationPredicate} onChange={(event) => setRelationPredicate(event.target.value)} aria-label="Predicate">
            {RELATION_PREDICATES.map((predicate) => (
              <option key={predicate} value={predicate}>
                {predicate}
              </option>
            ))}
          </select>
          <input
            type="search"
            placeholder="Search the related entity"
            value={relationQuery}
            onChange={(event) => setRelationQuery(event.target.value)}
          />
        </div>
        {relationCandidates.length > 0 && (
          <ul className="entity-merge-list">
            {relationCandidates.map((candidate) => (
              <li key={candidate.id}>
                <span>{candidate.label}</span>
                <span className="entity-muted">{candidate.description}</span>
                <button type="button" className="link-button" onClick={() => void handleAddRelation(candidate)}>
                  add "{relationPredicate}"
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {(() => {
        const stock = stockState(detail.entity.attributes, detail.usageTotals);
        if (!stock) {
          return null;
        }
        return (
          <section className="entity-section">
            <h3>Stock</h3>
            <div className={`stock-line stock-${stock.level}`}>
              <div className="stock-bar" aria-hidden="true">
                <span style={{ width: `${Math.round(stock.fraction * 100)}%` }} />
              </div>
              <span>
                <strong>{formatQuantity(stock.remaining)}</strong> left of {formatQuantity(stock.initial)} recorded
                {stock.used.value > 0 && ` · ${formatQuantity(stock.used)} used in ${detail.usages.length} ${detail.usages.length === 1 ? 'experiment' : 'experiments'}`}
              </span>
              {stock.level !== 'ok' && <span className="badge stock-badge">{stock.level === 'depleted' ? 'used up' : 'running low'}</span>}
            </div>
          </section>
        );
      })()}

      {detail.usages.length > 0 && (
        <section className="entity-section">
          <h3>Timeline</h3>
          {detail.usageTotals.length > 0 && (
            <div className="usage-totals">
              {detail.usageTotals.map((total) => (
                <span key={total.dimension} className="badge">
                  {total.dimension}: {formatQuantity(total.quantity)} total
                </span>
              ))}
            </div>
          )}
          <ul className="entity-usage-list entity-timeline">
            {usageTimeline(detail.usages).map((usage) => (
              <li key={usage.id}>
                <span className="timeline-date">{usage.date}</span>
                <button type="button" className="link-button" onClick={() => onOpenDocument(usage.documentId)}>
                  {usage.documentTitle}
                </button>
                <span className="usage-amounts">{usage.quantities.length > 0 ? usage.quantities.map(formatQuantity).join(', ') : '—'}</span>
                {usage.role && <span className="badge">{usage.role}</span>}
                {usage.cumulative.length > 0 && (
                  <span className="entity-muted" title="Running total up to this experiment">
                    Σ {usage.cumulative.map(formatQuantity).join(' · ')}
                  </span>
                )}
                {usage.sentence && <span className="usage-sentence" title={usage.sentence}>“{usage.sentence}”</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {detail.results.length > 0 && (
        <section className="entity-section">
          <h3>Results</h3>
          <table className="entity-results">
            <thead>
              <tr>
                <th>Date</th>
                <th>Measure</th>
                <th className="is-numeric">Value</th>
                <th>Where</th>
              </tr>
            </thead>
            <tbody>
              {detail.results.map((result) => (
                <tr key={result.id}>
                  <td className="timeline-date">{result.documentDate ?? result.documentCreatedAt.slice(0, 10)}</td>
                  <td>{result.measure}</td>
                  <td className="is-numeric">
                    {result.value}
                    {result.unit && ` ${result.unit}`}
                  </td>
                  <td>
                    <button type="button" className="link-button" onClick={() => onOpenDocument(result.documentId)}>
                      {result.documentTitle}
                    </button>
                    {result.sentence && (
                      <span className="usage-sentence" title={result.sentence}>
                        {result.source === 'prose' ? `“${result.sentence}”` : result.sentence}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {graph && (graph.coUsed.length > 0 || graph.ancestors.length > 0 || graph.descendants.length > 0) && (
        <section className="entity-section">
          <h3>Around this entity</h3>
          {graph.ancestors.length > 0 && (
            <div className="graph-row">
              <span className="entity-muted">Derived from</span>
              {graph.ancestors.map((node) => (
                <button key={node.id} type="button" className={`linked-entity linked-entity-${node.type ?? 'entity'}`} onClick={() => onOpenEntity(node.id)} title={node.depth > 1 ? `${node.depth} hops away` : undefined}>
                  {node.depth > 1 && <span className="entity-muted">{'› '.repeat(node.depth - 1)}</span>}
                  {node.label}
                </button>
              ))}
            </div>
          )}
          {graph.descendants.length > 0 && (
            <div className="graph-row">
              <span className="entity-muted">Derived here</span>
              {graph.descendants.map((node) => (
                <button key={node.id} type="button" className={`linked-entity linked-entity-${node.type ?? 'entity'}`} onClick={() => onOpenEntity(node.id)} title={node.depth > 1 ? `${node.depth} hops away` : undefined}>
                  {node.depth > 1 && <span className="entity-muted">{'› '.repeat(node.depth - 1)}</span>}
                  {node.label}
                </button>
              ))}
            </div>
          )}
          {graph.coUsed.length > 0 && (
            <div className="graph-row">
              <span className="entity-muted">Used together with</span>
              {graph.coUsed.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  className={`linked-entity linked-entity-${node.type}`}
                  onClick={() => onOpenEntity(node.id)}
                  title={`Both in: ${node.sharedDocuments.map((item) => item.title).join(', ')}`}
                >
                  {node.label}
                  <span className="linked-entity-amount">{node.sharedDocuments.length}×</span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="entity-section">
        <h3>Referenced in</h3>
        <ul className="entity-backlink-list">
          {detail.backlinks.length === 0 && <li className="entity-muted">Not referenced yet</li>}
          {detail.backlinks.map((backlink) => (
            <li key={backlink.id}>
              <button type="button" className="link-button" onClick={() => onOpenDocument(backlink.documentId)}>
                {backlink.documentTitle}
              </button>
              <span className="entity-muted">{backlink.documentKind}</span>
            </li>
          ))}
        </ul>
      </section>

      {!isDocument && (
        <section className="entity-section">
          <h3>Merge into another entity</h3>
          <input
            type="search"
            placeholder="Search the entity to keep"
            value={mergeQuery}
            onChange={(event) => setMergeQuery(event.target.value)}
            disabled={isMerging}
          />
          {mergeCandidates.length > 0 && (
            <ul className="entity-merge-list">
              {mergeCandidates.map((candidate) => (
                <li key={candidate.id}>
                  <span>{candidate.label}</span>
                  <span className="entity-muted">{candidate.description}</span>
                  <button type="button" className="link-button" onClick={() => void handleMerge(candidate)} disabled={isMerging}>
                    merge into this
                  </button>
                </li>
              ))}
            </ul>
          )}
          {mergeQuery.trim() && mergeCandidates.length === 0 && <div className="entity-muted">No other entities match</div>}
        </section>
      )}

      <div className="entity-meta">
        <span>id {detail.entity.id}</span>
        <span>updated {new Date(detail.entity.updatedAt).toLocaleString()}</span>
      </div>
    </div>
  );
}
