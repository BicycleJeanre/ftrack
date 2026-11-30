// Notes are commentary only. Targets use stable entity identities, never array
// positions, and a missing target does not invalidate or delete its note.
import { resolveBaseScenarioOccurrences } from '../domain/queries/resolve-scenario-occurrences.js';
export const NOTE_TARGET_KINDS = ['scenario', 'account', 'rule', 'occurrence', 'workshop-variable'];
export function validateScenarioNotes(notes) {
  const issues = [];
  if (!Array.isArray(notes)) return [{ path: 'notes', message: 'Must be an array' }];
  const ids = new Set();
  notes.forEach((note, index) => {
    const path = `notes[${index}]`;
    if (!note || typeof note !== 'object') { issues.push({ path, message: 'Must be an object' }); return; }
    if (typeof note.id !== 'string' || !note.id || ids.has(note.id)) issues.push({ path: `${path}.id`, message: 'Must be a unique nonempty string' });
    ids.add(note.id);
    if (typeof note.text !== 'string' || !note.text.trim() || note.text.length > 10000) issues.push({ path: `${path}.text`, message: 'Enter 1–10000 characters' });
    for (const field of ['createdAt', 'updatedAt']) if (typeof note[field] !== 'string' || !Number.isFinite(Date.parse(note[field]))) issues.push({ path: `${path}.${field}`, message: 'Must be a valid timestamp' });
    const target = note.target;
    if (target != null) {
      if (!NOTE_TARGET_KINDS.includes(target.kind)) issues.push({ path: `${path}.target.kind`, message: 'Unknown note target kind' });
      if (target.kind !== 'scenario' && (typeof target.id !== 'string' || !target.id || target.id.length > 200)) issues.push({ path: `${path}.target.id`, message: 'Stable item identity required' });
      if (target.field != null && (typeof target.field !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]{0,119}$/.test(target.field))) issues.push({ path: `${path}.target.field`, message: 'Use a field name, not an array index or executable path' });
      if (target.variantId != null && (target.kind !== 'occurrence' || typeof target.variantId !== 'string' || !target.variantId)) issues.push({ path: `${path}.target.variantId`, message: 'Snapshot identity is only valid for occurrence notes' });
    }
  });
  return issues;
}

export function noteTargetInfo(scenario, target) {
  const flowField = target?.kind === 'scenario' && /^planning\.businessModel\.flows\.flow_([A-Za-z0-9-]+)\.([A-Za-z0-9_.-]+)$/.exec(target.field || '');
  if (flowField) {
    const flow = scenario.planning?.businessModel?.flows?.find(row => row.id === flowField[1]);
    return { exists: Boolean(flow), label: `${flow?.name || 'Workshop flow'} · ${flowField[2]}${flow ? '' : ' (linked item unavailable)'}` };
  }
  if (!target || target.kind === 'scenario') return { exists: true, label: target?.field ? `Scenario · ${target.field}` : 'General scenario note' };
  let item;
  let label;
  if (target.kind === 'account') item = scenario.accounts?.find(row => String(row.id) === target.id);
  if (target.kind === 'rule') item = scenario.transactions?.find(row => String(row.id) === target.id);
  if (target.kind === 'workshop-variable') item = scenario.planning?.businessModel?.variables?.find(row => String(row.id) === target.id);
  if (target.kind === 'occurrence') {
    if (target.variantId) {
      item = scenario.planning?.periodVariants?.find(row => row.id === target.variantId)?.occurrences?.find(row => row.occurrenceKey === target.id);
    } else {
      item = scenario.transactionOccurrences?.find(row => row.occurrenceKey === target.id || `occurrence:${row.id}` === target.id);
      if (!item) {
        const match = /^tx:([^|]+)\|date:(\d{4}-\d{2}-\d{2})\|role:/.exec(target.id);
        const rule = match && scenario.transactions?.find(row => String(row.id) === match[1]);
        if (rule) {
          // A rule can survive while its schedule changes. Do not claim that an
          // old scheduled occurrence is still linked merely because the rule exists.
          try {
            item = resolveBaseScenarioOccurrences({ scenario, startDate: match[2], endDate: match[2] })
              .occurrences.find(row => row.occurrenceKey === target.id);
          } catch (_) { item = null; }
          label = `${rule.description || 'Transaction'} · ${match[2]}`;
        }
      }
    }
  }
  const name = label || item?.name || item?.description || `${target.kind} ${target.id}`;
  return { exists: Boolean(item), label: `${target.variantId ? 'What-if · ' : ''}${name}${target.field ? ` · ${target.field}` : ''}${item ? '' : ' (linked item unavailable)'}` };
}
