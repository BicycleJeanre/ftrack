import { createModal } from './modal-factory.js';
import { createGrid } from '../grids/grid-factory.js';
import { createScenarioAccountSelectors } from '../widgets/scenario-account-select.js';
import { getScenario } from '../../../app/services/data-service.js';
import * as Notes from '../../../app/managers/scenario-note-manager.js';
import { NOTE_TARGET_KINDS, noteTargetInfo } from '../../../shared/scenario-notes.js';
import { resolveBaseScenarioOccurrences } from '../../../domain/queries/resolve-scenario-occurrences.js';
import { formatDateOnly, parseDateOnly } from '../../../shared/date-utils.js';
import { confirmDialog, notifyError } from '../../../shared/notifications.js';

export async function openScenarioNotes({ scenarioId, initialTarget = null, onChanged = () => {} } = {}) {
  let scenario = await getScenario(scenarioId);
  if (!scenario) throw new Error('Choose a scenario first.');
  let table, pickers, generation = 0, activeNote = null, target = initialTarget;
  const { modal, close } = createModal({ contentClass: 'scenario-notes-modal', onClose: () => { generation++; table?.destroy(); pickers?.destroy(); } });
  const el = (tag, text, parent = modal) => { const node = document.createElement(tag); node.textContent = text || ''; parent.append(node); return node; };
  const button = (text, parent, action) => { const node = el('button', text, parent); node.type = 'button'; node.className = 'icon-btn';
    node.addEventListener('click', async () => { try { await action(); } catch (error) { notifyError(error.message); } }); return node; };
  const field = (label, input, parent) => { const wrap = el('label', label, parent); wrap.className = 'notes-field'; input.setAttribute('aria-label', label); wrap.append(input); return input; };
  function select(options, value = '') { const control = document.createElement('select');
    options.forEach(([id, text]) => { const option = document.createElement('option'); option.value = id; option.textContent = text; control.append(option); }); control.value = value; return control; }
  const kinds = { scenario: 'Scenario / general', account: 'Account', rule: 'Recurring / plan rule', occurrence: 'Period transaction',
    'workshop-variable': 'Workshop variable' };
  let targetOnly = Boolean(initialTarget);
  async function render() {
    if (!modal.isConnected) return;
    const current = ++generation; table?.destroy(); pickers?.destroy(); modal.replaceChildren();
    const header = el('div'); header.className = 'modal-header'; el('h2', 'Scenario working notes', header); button('Close', header, close);
    const body = el('div'); body.className = 'modal-body';
    el('p', 'Working context, assumptions and comments—not reminders. Notes are saved with this scenario. Linked notes stay readable if an item is removed.', body);
    el('p', initialTarget && targetOnly ? `Notes for ${noteTargetInfo(scenario, initialTarget).label}` : `${scenario.notes?.length || 0} notes in ${scenario.name}`, body);
    button(targetOnly ? 'Show all notes' : 'New general note', body, () => { targetOnly = false; activeNote = null; target = null; return render(); });
    const grid = el('div', '', body); grid.className = 'scenario-notes-grid';
    const editor = el('form', '', body); editor.className = 'scenario-note-editor';
    el('h3', activeNote ? 'Edit note' : 'Add note', editor);
    const text = field('Working note', document.createElement('textarea'), editor); text.rows = 5; text.maxLength = 10000; text.value = activeNote?.text || '';
    const kind = field('Attach to', select(NOTE_TARGET_KINDS.map(value => [value, kinds[value]]), target?.kind || 'scenario'), editor);
    const targetHost = el('div', '', editor); let itemControl;
    const month = document.createElement('input'); month.type = 'month';
    const date = /^tx:[^|]+\|date:(\d{4}-\d{2})/.exec(target?.id || '')?.[1] || scenario.timeframe?.startDate?.slice(0, 7);
    month.value = date || formatDateOnly(new Date()).slice(0, 7);
    pickers = createScenarioAccountSelectors({ getScenario: () => scenario, onError: error => notifyError(error.message) });
    function populateTarget() {
      targetHost.replaceChildren(); const currentId = target?.kind === kind.value ? target.id : '';
      if (kind.value === 'scenario') { itemControl = null; return; }
      if (kind.value === 'account') {
        itemControl = pickers.create({ label: 'Linked account', selectedId: currentId, allowCreate: false });
        field('Linked account', itemControl, targetHost); return;
      }
      let rows = [];
      if (kind.value === 'rule') rows = scenario.transactions || [];
      if (kind.value === 'workshop-variable') rows = scenario.planning?.businessModel?.variables || [];
      if (kind.value === 'occurrence') {
        field('Transaction month', month, targetHost);
        if (target?.variantId) rows = scenario.planning?.periodVariants?.find(row => row.id === target.variantId)?.occurrences || [];
        else {
          try { const from = parseDateOnly(`${month.value}-01`); const to = new Date(from.getFullYear(), from.getMonth() + 1, 0);
            rows = resolveBaseScenarioOccurrences({ scenario, startDate: formatDateOnly(from), endDate: formatDateOnly(to) }).occurrences;
          } catch (_) { rows = scenario.transactionOccurrences || []; }
        }
      }
      const options = [['', 'Choose linked item'], ...rows.map(row => [String(row.occurrenceKey || row.id),
        `${row.name || row.description || row.id}${row.scheduledDate ? ` · ${row.scheduledDate}` : ''}`])];
      if (currentId && !options.some(([id]) => id === String(currentId))) options.push([currentId, `Unavailable / outside this month: ${currentId}`]);
      itemControl = field('Linked item', select(options, currentId), targetHost);
    }
    month.addEventListener('change', populateTarget); kind.addEventListener('change', populateTarget); populateTarget();
    const property = document.createElement('input'); property.type = 'text'; property.placeholder = 'Optional, e.g. plannedAmount or timeframe.startDate';
    property.value = target?.field || ''; field('Field (optional)', property, editor);
    const error = el('p', '', editor); error.setAttribute('role', 'alert');
    const actions = el('div', '', editor); actions.className = 'modal-footer';
    const save = button(activeNote ? 'Save note' : 'Add note', actions, async () => {
      save.disabled = true; error.textContent = '';
      try {
        const nextTarget = kind.value === 'scenario' && !property.value.trim() ? null : { kind: kind.value,
          id: kind.value === 'scenario' ? null : itemControl?.value || '', field: property.value.trim() || null,
          ...(kind.value === 'occurrence' && target?.variantId ? { variantId: target.variantId } : {}) };
        if (activeNote) await Notes.update(scenarioId, activeNote.id, { text: text.value, target: nextTarget });
        else await Notes.create(scenarioId, { text: text.value, target: nextTarget });
        scenario = await getScenario(scenarioId); activeNote = null; target = targetOnly ? initialTarget : null;
        await onChanged(scenario); await render();
      } catch (failure) { error.textContent = failure.message; save.disabled = false; }
    });
    button('Cancel editing', actions, () => { activeNote = null; target = targetOnly ? initialTarget : null; return render(); });
    editor.addEventListener('submit', event => { event.preventDefault(); save.click(); });
    const sameTarget = value => ['kind', 'id', 'field', 'variantId'].every(key => (value?.[key] || null) === (initialTarget?.[key] || null));
    const notes = (scenario.notes || []).filter(note => !targetOnly || sameTarget(note.target));
    const rows = notes.map(note => {
      const info = noteTargetInfo(scenario, note.target);
      return { ...note, location: info.label, linkStatus: info.exists ? note.target ? 'Linked' : 'General' : 'Unavailable link' };
    });
    try {
      const next = await createGrid(grid, { data: rows, index: 'id', rowHeight: undefined, responsiveLayout: false, layout: 'fitColumns', height: '260px', columns: [
        { title: 'Note', field: 'text', headerFilter: 'input', minWidth: 220, formatter: cell => { const node = document.createElement('div'); node.textContent = cell.getValue(); node.style.whiteSpace = 'pre-wrap'; return node; } },
        { title: 'Attached to', field: 'location', headerFilter: 'input', minWidth: 180 },
        { title: 'Link', field: 'linkStatus', headerFilter: 'input', width: 130 },
        { title: 'Updated', field: 'updatedAt', width: 170, formatter: cell => new Date(cell.getValue()).toLocaleString() },
        { title: 'Actions', headerSort: false, width: 150, formatter: cell => {
          const wrap = document.createElement('div'); const note = cell.getRow().getData();
          button('Edit', wrap, () => { activeNote = note; target = note.target; return render(); });
          button('Delete', wrap, async () => { if (!await confirmDialog('Delete this working note? Financial records are not affected.')) return;
            await Notes.remove(scenarioId, note.id); scenario = await getScenario(scenarioId); await onChanged(scenario); await render(); }); return wrap;
        } }
      ] });
      if (current !== generation || !modal.isConnected) next.destroy(); else table = next;
    } catch (failure) { error.textContent = failure.message; }
  }
  await render(); return { close };
}
