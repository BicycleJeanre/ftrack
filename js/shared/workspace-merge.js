// Field-level change tracking and three-way reconciliation. No financial math.
const MISSING = Symbol('missing');
const clone = value => value === MISSING ? MISSING : structuredClone(value);
const object = value => value !== MISSING && value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (a, b) => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => equal(value, b[i]));
  if (object(a) && object(b)) return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
  return false;
};
const pathKey = path => JSON.stringify(path);
function keyed(values) {
  if (!Array.isArray(values)) return null;
  const entries = values.map(value => {
    if (object(value)) {
      const key = value.occurrenceKey ?? value.id ?? value.variable ?? value.scenarioId ?? value.effectiveDate ??
        (value.startDate && value.endDate ? ['period', value.periodTypeId ?? value.periodType ?? '', value.startDate, value.endDate] : null);
      return key == null ? null : [`@${JSON.stringify(key)}`, value];
    }
    return value == null || ['string', 'number', 'boolean'].includes(typeof value) ? [`=${JSON.stringify(value)}`, value] : null;
  });
  if (entries.some(value => !value) || new Set(entries.map(([key]) => key)).size !== entries.length) return null;
  return new Map(entries);
}
const fields = data => data?.syncMetadata?.fields || {};
function compare(a, b) {
  const left = String(a?.writer || ''), right = String(b?.writer || '');
  return (a?.at || 0) - (b?.at || 0) || (left < right ? -1 : left > right ? 1 : 0);
}
function stampFor(data, path, descendants = false) {
  let stamp = null;
  for (let length = 0; length <= path.length; length++) {
    const candidate = fields(data)[pathKey(path.slice(0, length))];
    if (compare(candidate, stamp) > 0) stamp = candidate;
  }
  if (descendants) for (const [key, candidate] of Object.entries(fields(data))) {
    const parts = JSON.parse(key);
    if (parts.length > path.length && path.every((part, i) => part === parts[i]) && compare(candidate, stamp) > 0) stamp = candidate;
  }
  return stamp;
}
export function validSyncMetadata(metadata) {
  if (metadata === undefined) return true;
  if (!object(metadata) || metadata.version !== 1 || !object(metadata.fields)) return false;
  return Object.entries(metadata.fields).every(([key, stamp]) => {
    try {
      const path = JSON.parse(key);
      return Array.isArray(path) && ['scenarios', 'migrationReport'].includes(path[0]) && path.every(part => typeof part === 'string') &&
        object(stamp) && Number.isSafeInteger(stamp.at) && stamp.at > 0 && typeof stamp.writer === 'string' && stamp.writer.length > 0 && stamp.writer.length <= 120;
    } catch (_) { return false; }
  });
}
function diff(before, after, path, changed) {
  if (equal(before, after)) return;
  const left = keyed(before), right = keyed(after);
  if (left && right) {
    if (!equal([...left.keys()], [...right.keys()])) changed.push([...path, '$order']);
    for (const key of new Set([...left.keys(), ...right.keys()])) diff(left.has(key) ? left.get(key) : MISSING, right.has(key) ? right.get(key) : MISSING, [...path, key], changed);
  } else if (object(before) && object(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) diff(Object.hasOwn(before, key) ? before[key] : MISSING, Object.hasOwn(after, key) ? after[key] : MISSING, [...path, key], changed);
  } else changed.push(path);
}
export function stampWorkspaceChanges(before, after, writer, now = Date.now()) {
  const changed = [];
  for (const key of ['scenarios', 'migrationReport']) diff(before?.[key] ?? MISSING, after?.[key] ?? MISSING, [key], changed);
  if (!changed.length) return { data: after, changed: false };
  const known = [...Object.values(fields(before)), ...Object.values(fields(after))].reduce((latest, stamp) => Math.max(latest, stamp.at), 0);
  const stamp = { at: Math.max(now, known + 1), writer };
  const next = { ...fields(before) };
  for (const [key, value] of Object.entries(fields(after))) if (compare(value, next[key]) > 0) next[key] = value;
  for (const path of changed) next[pathKey(path)] = stamp;
  return { data: { ...after, syncMetadata: { version: 1, fields: next } }, changed: true };
}
export function sameSyncedContent(left, right) {
  return ['scenarios', 'migrationReport', 'syncMetadata'].every(key => equal(left?.[key], right?.[key]));
}
export function mergeWorkspaces(base, local, remote) {
  for (const data of [base, local, remote]) if (!validSyncMetadata(data?.syncMetadata)) throw new Error('Invalid field-level sync history.');
  const decisions = [], unresolved = [];
  const choose = (before, left, right, path) => {
    const a = stampFor(local, path, true), b = stampFor(remote, path, true);
    // A tracked deletion must not be resurrected by an older offline snapshot.
    if (equal(left, before) && (!a || !b || compare(b, a) >= 0)) return clone(right);
    if (equal(right, before) && (!a || !b || compare(a, b) >= 0)) return clone(left);
    if (!a || !b) { unresolved.push(pathKey(path)); return clone(left); }
    const localWins = compare(a, b) >= 0;
    decisions.push({ path: pathKey(path), winner: localWins ? 'local' : 'remote', timestamp: localWins ? a.at : b.at });
    return clone(localWins ? left : right);
  };
  const visit = (before, left, right, path) => {
    if (equal(left, right)) return clone(left);
    if (before === MISSING && object(left) && object(right) && (left.id != null || left.occurrenceKey)) {
      const error = new Error('Different new records share a legacy ID. Both versions are retained; review their identities before merging.');
      error.name = 'EntityIdCollisionError'; throw error;
    }
    if (left === MISSING || right === MISSING) return choose(before, left, right, path);
    const a = keyed(left), b = keyed(right), original = keyed(before);
    if (a && b && (original || before === MISSING)) {
      const common = original || new Map();
      const keys = [...new Set([...common.keys(), ...a.keys(), ...b.keys()])].sort();
      const values = new Map(keys.map(key => [key, visit(common.has(key) ? common.get(key) : MISSING, a.has(key) ? a.get(key) : MISSING, b.has(key) ? b.get(key) : MISSING, [...path, key])]));
      const order = compare(stampFor(local, [...path, '$order']), stampFor(remote, [...path, '$order'])) >= 0 ? [...a.keys()] : [...b.keys()];
      return [...new Set([...order, ...keys])].filter(key => values.get(key) !== MISSING).map(key => values.get(key));
    }
    if (object(left) && object(right) && object(before)) {
      const result = Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(left), ...Object.keys(right)])].sort().flatMap(key => {
        const value = visit(Object.hasOwn(before, key) ? before[key] : MISSING, Object.hasOwn(left, key) ? left[key] : MISSING, Object.hasOwn(right, key) ? right[key] : MISSING, [...path, key]);
        return value === MISSING ? [] : [[key, value]];
      }));
      // The amount is derived from payment/planned lines, not a competing edit.
      if (Array.isArray(result.lineItems) && !equal(left.lineItems, right.lineItems) &&
          !equal(left.lineItems, before.lineItems) && !equal(right.lineItems, before.lineItems)) {
        const total = result.lineItems.reduce((sum, line) => sum + Math.abs(Number(line.amount || 0)), 0);
        if (result.status === 'actual') result.actualAmount = total;
        else if (result.status === 'planned') result.plannedAmount = total;
      }
      return result;
    }
    return choose(before, left, right, path);
  };
  // Device navigation is not shared financial data and never wins over edits.
  const data = { ...local, scenarios: visit(base.scenarios, local.scenarios, remote.scenarios, ['scenarios']) };
  // Decoding a legacy revision may run the same migration at different times.
  // Audit-only migration timestamps must not cause financial-data conflicts.
  const auditEquivalent = local.migrationReport && remote.migrationReport && equal(
    { ...local.migrationReport, migratedAt: null }, { ...remote.migrationReport, migratedAt: null });
  const report = auditEquivalent
    ? clone(String(local.migrationReport.migratedAt) >= String(remote.migrationReport.migratedAt) ? local.migrationReport : remote.migrationReport)
    : visit(base.migrationReport ?? MISSING, local.migrationReport ?? MISSING, remote.migrationReport ?? MISSING, ['migrationReport']);
  if (report === MISSING) delete data.migrationReport; else data.migrationReport = report;
  const clocks = { ...fields(local) };
  for (const [key, stamp] of Object.entries(fields(remote))) if (compare(stamp, clocks[key]) > 0) clocks[key] = stamp;
  if (Object.keys(clocks).length) data.syncMetadata = { version: 1, fields: clocks };
  if (unresolved.length) {
    const error = new Error('Some competing changes have no reliable field timestamps. Review the versions before merging.');
    error.name = 'UntrackedSyncConflictError'; error.paths = unresolved; throw error;
  }
  const beforeDerived = clone(data);
  const latest = Object.values(clocks).reduce((value, stamp) => Math.max(value, stamp.at), 0) + 1;
  for (const scenario of data.scenarios) {
    const left = local.scenarios.find(item => item.id === scenario.id), right = remote.scenarios.find(item => item.id === scenario.id);
    if (scenario.projection && left && right && !equal(scenario, left) && !equal(scenario, right)) {
      scenario.projection = { ...scenario.projection, stale: true,
        staleAt: new Date(latest).toISOString(), staleReason: 'Merged concurrent edits; refresh projections' };
    }
  }
  return { data: stampWorkspaceChanges(beforeDerived, data, 'sync-merge', latest).data, decisions };
}
