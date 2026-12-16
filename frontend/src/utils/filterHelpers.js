export const FILTER_OPERATOR_OPTIONS = [
  { value: 'equals', label: 'Equals (=)', kind: 'single' },
  { value: 'not_equals', label: 'Not equals (!=)', kind: 'single' },
  { value: 'greater_than', label: 'Greater than (>)', kind: 'single' },
  { value: 'greater_than_or_equal', label: 'Greater or equal (>=)', kind: 'single' },
  { value: 'less_than', label: 'Less than (<)', kind: 'single' },
  { value: 'less_than_or_equal', label: 'Less or equal (<=)', kind: 'single' },
  { value: 'contains', label: 'Contains', kind: 'text' },
  { value: 'starts_with', label: 'Starts with', kind: 'text' },
  { value: 'ends_with', label: 'Ends with', kind: 'text' },
  { value: 'in', label: 'In list (comma-separated)', kind: 'list' },
  { value: 'not_in', label: 'Not in list (comma-separated)', kind: 'list' },
  { value: 'between', label: 'Between (min, max)', kind: 'range' },
  { value: 'is_null', label: 'Is null', kind: 'none' },
  { value: 'is_not_null', label: 'Is not null', kind: 'none' },
];

export const OPERATOR_KIND_MAP = Object.fromEntries(
  FILTER_OPERATOR_OPTIONS.map((item) => [item.value, item.kind]),
);

function parseTypedScalar(raw, colInfo) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return null;
  }
  const type = String(colInfo?.inferred_type || '').toLowerCase();
  if (
    (type.includes('int') ||
      type.includes('float') ||
      type.includes('decimal') ||
      type.includes('numeric')) &&
    !colInfo?.is_identifier_like
  ) {
    const num = Number(trimmed);
    if (!Number.isNaN(num)) {
      return num;
    }
  }
  if (type.includes('bool')) {
    if (trimmed.toLowerCase() === 'true') return true;
    if (trimmed.toLowerCase() === 'false') return false;
  }
  return trimmed;
}

/**
 * Convert UI FilterBuilder draft `{ logic, conditions }` into backend FilterGroup or null.
 */
export function buildFilterGroupPayload(draft, columns = []) {
  if (!draft || !Array.isArray(draft.conditions) || draft.conditions.length === 0) {
    return null;
  }
  const byName = new Map(columns.map((c) => [c.column_name, c]));
  const compiled = [];

  for (const rule of draft.conditions) {
    if (!rule?.column || !rule?.operator) {
      continue;
    }
    const kind = OPERATOR_KIND_MAP[rule.operator] || 'single';
    const colInfo = byName.get(rule.column);

    if (kind === 'none') {
      compiled.push({
        column: rule.column,
        operator: rule.operator,
      });
      continue;
    }

    if (kind === 'list') {
      const listRaw = String(rule.rawValues ?? '')
        .split(',')
        .map((s) => parseTypedScalar(s, colInfo))
        .filter((v) => v !== null && v !== '');
      if (listRaw.length === 0) {
        continue;
      }
      compiled.push({
        column: rule.column,
        operator: rule.operator,
        values: listRaw,
        case_sensitive: Boolean(rule.case_sensitive),
      });
      continue;
    }

    if (kind === 'range') {
      const lo = parseTypedScalar(rule.rangeStart, colInfo);
      const hi = parseTypedScalar(rule.rangeEnd, colInfo);
      if (lo === null || hi === null) {
        continue;
      }
      compiled.push({
        column: rule.column,
        operator: 'between',
        values: [lo, hi],
      });
      continue;
    }

    const val = parseTypedScalar(rule.rawValue, colInfo);
    if (val === null) {
      continue;
    }
    compiled.push({
      column: rule.column,
      operator: rule.operator,
      value: val,
      case_sensitive: kind === 'text' ? Boolean(rule.case_sensitive) : false,
    });
  }

  if (compiled.length === 0) {
    return null;
  }

  return {
    logic: draft.logic === 'OR' ? 'OR' : 'AND',
    conditions: compiled,
  };
}

export function createEmptyFilterDraft() {
  return { logic: 'AND', conditions: [] };
}
