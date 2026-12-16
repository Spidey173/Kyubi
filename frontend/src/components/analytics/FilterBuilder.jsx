import { useMemo } from 'react';
import {
  createEmptyFilterDraft,
  FILTER_OPERATOR_OPTIONS,
  OPERATOR_KIND_MAP,
} from '../../utils/filterHelpers';

export function FilterBuilder({
  columns = [],
  value,
  onChange,
  title = 'Filters',
  compact = false,
  allowedOperators = null,
}) {
  const draft = value || { logic: 'AND', conditions: [] };
  const conditions = Array.isArray(draft.conditions) ? draft.conditions : [];

  const operatorOptions = useMemo(() => {
    if (!allowedOperators || allowedOperators.length === 0) {
      return FILTER_OPERATOR_OPTIONS;
    }
    const allowedSet = new Set(allowedOperators);
    return FILTER_OPERATOR_OPTIONS.filter((opt) => allowedSet.has(opt.value));
  }, [allowedOperators]);

  const colNames = useMemo(() => columns.map((c) => c.column_name), [columns]);
  const colMap = useMemo(() => new Map(columns.map((c) => [c.column_name, c])), [columns]);

  const handleAddRule = () => {
    const firstCol = colNames[0] || '';
    const firstColMeta = colMap.get(firstCol);
    const defaultOps = firstColMeta?.supported_filter_operators;
    const defaultOp =
      Array.isArray(defaultOps) && defaultOps.length > 0
        ? defaultOps[0]
        : operatorOptions[0]?.value || 'equals';

    onChange({
      ...draft,
      conditions: [
        ...conditions,
        {
          id: `${Date.now()}-${conditions.length}`,
          column: firstCol,
          operator: defaultOp,
          rawValue: '',
          rawValues: '',
          rangeStart: '',
          rangeEnd: '',
          case_sensitive: false,
        },
      ],
    });
  };

  const handleUpdateRule = (index, patch) => {
    const next = conditions.map((c, idx) => (idx === index ? { ...c, ...patch } : c));
    onChange({ ...draft, conditions: next });
  };

  const handleRemoveRule = (index) => {
    onChange({
      ...draft,
      conditions: conditions.filter((_, idx) => idx !== index),
    });
  };

  return (
    <div className={compact ? 'surface-subtle p-2 rounded border' : 'surface-card p-3'}>
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
        <div className="d-flex align-items-center gap-2">
          <span className="small fw-semibold">{title}</span>
          {conditions.length > 1 && (
            <select
              aria-label="Filter combination logic"
              className="form-select form-select-sm w-auto"
              value={draft.logic || 'AND'}
              onChange={(e) => onChange({ ...draft, logic: e.target.value })}
            >
              <option value="AND">Match ALL (AND)</option>
              <option value="OR">Match ANY (OR)</option>
            </select>
          )}
        </div>
        <div className="d-flex gap-2">
          {conditions.length > 0 && (
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm"
              onClick={() => onChange(createEmptyFilterDraft())}
            >
              Clear Filters
            </button>
          )}
          <button
            type="button"
            className="btn btn-outline-primary btn-sm"
            disabled={colNames.length === 0}
            onClick={handleAddRule}
          >
            + Add Filter Rule
          </button>
        </div>
      </div>

      {conditions.length === 0 ? (
        <div className="small text-muted">
          No active filter rules. Add a condition to slice results deterministically on the backend.
        </div>
      ) : (
        <div className="d-flex flex-column gap-2">
          {conditions.map((rule, idx) => {
            const colMeta = colMap.get(rule.column);
            const colAllowedOps = Array.isArray(colMeta?.supported_filter_operators)
              ? operatorOptions.filter((o) => colMeta.supported_filter_operators.includes(o.value))
              : operatorOptions;
            const kind = OPERATOR_KIND_MAP[rule.operator] || 'single';

            return (
              <div
                key={rule.id || idx}
                className="row g-2 align-items-center bg-white border rounded p-2 mx-0"
              >
                <div className="col-12 col-md-3">
                  <select
                    aria-label={`Filter column ${idx + 1}`}
                    className="form-select form-select-sm"
                    value={rule.column}
                    onChange={(e) => handleUpdateRule(idx, { column: e.target.value })}
                  >
                    {colNames.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="col-12 col-md-3">
                  <select
                    aria-label={`Filter operator ${idx + 1}`}
                    className="form-select form-select-sm"
                    value={rule.operator}
                    onChange={(e) => handleUpdateRule(idx, { operator: e.target.value })}
                  >
                    {(colAllowedOps.length > 0 ? colAllowedOps : operatorOptions).map((op) => (
                      <option key={op.value} value={op.value}>
                        {op.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="col-12 col-md-5">
                  {kind === 'none' ? (
                    <span className="small text-muted">No value required</span>
                  ) : kind === 'range' ? (
                    <div className="d-flex gap-1 align-items-center">
                      <input
                        type="text"
                        aria-label={`Filter range start ${idx + 1}`}
                        className="form-control form-control-sm"
                        placeholder="Min"
                        value={rule.rangeStart ?? ''}
                        onChange={(e) => handleUpdateRule(idx, { rangeStart: e.target.value })}
                      />
                      <span className="small text-muted">to</span>
                      <input
                        type="text"
                        aria-label={`Filter range end ${idx + 1}`}
                        className="form-control form-control-sm"
                        placeholder="Max"
                        value={rule.rangeEnd ?? ''}
                        onChange={(e) => handleUpdateRule(idx, { rangeEnd: e.target.value })}
                      />
                    </div>
                  ) : kind === 'list' ? (
                    <input
                      type="text"
                      aria-label={`Filter values list ${idx + 1}`}
                      className="form-control form-control-sm"
                      placeholder="e.g. A, B, C"
                      value={rule.rawValues ?? ''}
                      onChange={(e) => handleUpdateRule(idx, { rawValues: e.target.value })}
                    />
                  ) : (
                    <div className="d-flex gap-2 align-items-center">
                      <input
                        type="text"
                        aria-label={`Filter value ${idx + 1}`}
                        className="form-control form-control-sm"
                        placeholder="Enter value..."
                        value={rule.rawValue ?? ''}
                        onChange={(e) => handleUpdateRule(idx, { rawValue: e.target.value })}
                      />
                      {kind === 'text' && (
                        <label className="form-check-label small text-nowrap d-flex align-items-center gap-1">
                          <input
                            type="checkbox"
                            className="form-check-input mt-0"
                            checked={Boolean(rule.case_sensitive)}
                            onChange={(e) =>
                              handleUpdateRule(idx, { case_sensitive: e.target.checked })
                            }
                          />
                          Case
                        </label>
                      )}
                    </div>
                  )}
                </div>

                <div className="col-12 col-md-1 text-end">
                  <button
                    type="button"
                    className="btn btn-outline-danger btn-sm"
                    aria-label={`Remove filter rule ${idx + 1}`}
                    onClick={() => handleRemoveRule(idx)}
                  >
                    ✕
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
