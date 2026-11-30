import * as Store from '../services/storage-service.js';
import { validateScenarioNotes, noteTargetInfo } from '../../shared/scenario-notes.js';

async function mutate(scenarioId, action) {
  const result = await Store.transaction(async data => {
    const scenario = data.scenarios.find(row => Number(row.id) === Number(scenarioId));
    if (!scenario) throw new Error('Scenario not found.');
    scenario.notes ??= [];
    action(scenario);
    const issues = validateScenarioNotes(scenario.notes);
    if (issues.length) throw new Error(issues.map(row => row.message).join(' '));
    // Commentary does not change a budget, freeze history, or stale projections.
    return data;
  });
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('scenario:notesChanged', { detail: { scenarioId } }));
  return result;
}
const targetOf = target => !target ? null : { kind: target.kind, id: target.kind === 'scenario' ? null : String(target.id ?? ''),
  field: target.field || null, ...(target.variantId ? { variantId: target.variantId } : {}) };

export async function create(scenarioId, { text, target = null } = {}) {
  return mutate(scenarioId, scenario => {
    const normalized = targetOf(target);
    if (!noteTargetInfo(scenario, normalized).exists) throw new Error('Choose an existing item or save a general scenario note.');
    const now = new Date().toISOString();
    scenario.notes.push({ id: crypto.randomUUID(), text, target: normalized, createdAt: now, updatedAt: now });
  });
}
export async function update(scenarioId, noteId, updates = {}) {
  return mutate(scenarioId, scenario => {
    const note = scenario.notes.find(row => row.id === noteId);
    if (!note) throw new Error('Note not found.');
    if (Object.hasOwn(updates, 'text')) note.text = updates.text;
    if (Object.hasOwn(updates, 'target')) {
      const target = targetOf(updates.target);
      if (JSON.stringify(target) !== JSON.stringify(note.target) && !noteTargetInfo(scenario, target).exists) throw new Error('Choose an existing item or detach this note.');
      note.target = target;
    }
    note.updatedAt = new Date().toISOString();
  });
}
export async function remove(scenarioId, noteId) {
  return mutate(scenarioId, scenario => {
    if (!scenario.notes.some(row => row.id === noteId)) throw new Error('Note not found.');
    scenario.notes = scenario.notes.filter(row => row.id !== noteId);
  });
}
