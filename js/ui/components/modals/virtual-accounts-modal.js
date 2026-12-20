import { createModal } from './modal-factory.js';
import { createScenarioAccountSelectors } from '../widgets/scenario-account-select.js';
import { createGrid } from '../grids/grid-factory.js';
import { resolveBaseScenarioOccurrences } from '../../../domain/queries/resolve-scenario-occurrences.js';
import { resolveScenarioVirtualBudgets } from '../../../domain/queries/resolve-scenario-virtual-budgets.js';
import * as Budget from '../../../app/managers/virtual-budget-manager.js';
import { getScenario } from '../../../app/services/data-service.js';
import { confirmDialog, notifyError } from '../../../shared/notifications.js';
import { formatCurrency } from '../../../shared/format-utils.js';

// The fields are embedded in the existing account editors. The modal wrapper is
// retained only for checker drafts; draft repairs never write browser storage.
export async function openVirtualAccountsModal({ scenarioId, draft = null, startDate, endDate, onSaved = () => {}, container = null, accountId = null, allocationId = '' } = {}) {
  let scenario = structuredClone(draft || await getScenario(scenarioId));
  if (!scenario) throw new Error('Choose a scenario first.');
  let table;
  let pickers;
  let selectedId = '';
  let generation = 0;
  const inline = Boolean(container);
  if (inline) selectedId = scenario.virtualBudgetAllocations?.find(row => Number(row.virtualAccountId) === Number(accountId) && (!allocationId || row.id === allocationId))?.id || '';
  const dispose = () => { generation += 1; table?.destroy(); pickers?.destroy(); };
  const { modal, close } = inline ? { modal: container, close: dispose } : createModal({ contentClass: 'virtual-accounts-modal', onClose: dispose });
  if (inline) { modal.classList.add('account-virtual-settings', 'form-field--full'); modal.__disposeVirtual = dispose; }
  else { modal.style.width = 'min(1200px, 96vw)'; modal.style.maxWidth = '96vw'; }
  const el = (tag, text = '', parent = modal) => {
    const node = document.createElement(tag); node.textContent = text; parent.append(node); return node;
  };
  const button = (parent, label, action) => {
    const node = el('button', label, parent); node.type = 'button'; node.className = 'icon-btn';
    node.addEventListener('click', async () => { if (inline) modal.dataset.virtualBusy = 'true'; node.disabled = true;
      try { await action(); } catch (error) { notifyError(error.message); }
      finally {
        node.disabled = false;
        if (inline) {
          if (modal.isConnected && document.activeElement === document.body) {
            (node.isConnected ? node : modal.querySelector('input:not([disabled]), select:not([disabled]), button:not([disabled])'))?.focus();
          }
          delete modal.dataset.virtualBusy;
        }
      } }); return node;
  };
  const field = (parent, label, control) => {
    const wrap = el('label', '', parent); wrap.className = 'accounts-detail-field';
    el('span', label, wrap); wrap.append(control); control.setAttribute('aria-label', label); return control;
  };
  const input = (type, value = '') => { const node = document.createElement('input'); node.type = type; node.value = value; return node; };
  const select = (options, value) => {
    const node = document.createElement('select');
    options.forEach(([value, label]) => { const option = document.createElement('option'); option.value = value; option.textContent = label; node.append(option); });
    if (value != null) node.value = value; return node;
  };
  async function refreshed() {
    const keepFocus = inline && modal.contains(document.activeElement);
    if (!draft) scenario = structuredClone(await getScenario(scenario.id));
    await onSaved(structuredClone(scenario));
    if (modal.isConnected) {
      render();
      if (keepFocus) modal.querySelector('input:not([disabled]), select:not([disabled]), button:not([disabled])')?.focus();
    }
  }
  function render() {
    const restoreFocus = inline && modal.contains(document.activeElement);
    table?.destroy(); pickers?.destroy(); modal.replaceChildren();
    const header = el('div'); header.className = inline ? 'accounts-detail-heading' : 'modal-header'; el(inline ? 'h4' : 'h2', inline ? 'Account behavior & budget' : 'Virtual accounts & budgets', header);
    if (!inline) button(header, 'Close', close);
    const body = el('div'); body.className = 'modal-body';
    if (!inline) el('p', 'Build fixed or calculated budgets within accounts. Actual spending rolls up from linked details; it never locks a period. Rollover is off.', body);
    pickers = createScenarioAccountSelectors({ getScenario: () => scenario,
      onCreated: (_account, updated) => { scenario = updated; }, onError: error => notifyError(error.message) });
    const convert = el('section', '', body); if (!inline) el('h3', 'Account behavior', convert);
    const conversionRow = el('div', '', convert); conversionRow.className = 'virtual-budget-fields';
    const currentAccount = inline ? scenario.accounts.find(row => Number(row.id) === Number(accountId)) : null;
    if (inline && !currentAccount) throw new Error('Account not found.');
    const account = inline ? { value: String(accountId) } : field(conversionRow, 'Account to convert', pickers.create({ label: 'Account to convert', allowCreate: !draft }));
    const behavior = inline ? field(conversionRow, 'Account behavior', select([['standard', 'Standard'], ['virtual', 'Virtual']], currentAccount.behavior || 'standard')) : null;
    if (currentAccount?.behavior === 'virtual') behavior.disabled = true;
    const effective = field(conversionRow, 'Virtual from', input('date', currentAccount?.behaviorEffectiveDate || startDate || scenario.timeframe?.startDate || ''));
    if (inline) { effective.parentElement.hidden = currentAccount.behavior !== 'virtual'; effective.readOnly = currentAccount.behavior === 'virtual'; }
    const conversion = button(conversionRow, inline ? 'Save account behavior' : 'Preview conversion', async () => {
      if (inline && behavior.value !== 'virtual') return;
      const chosen = scenario.accounts.find((row) => Number(row.id) === Number(account.value));
      if (!chosen) throw new Error('Choose an account.');
      if (chosen.behavior === 'virtual') throw new Error('This account is already Virtual.');
      const preview = draft ? { affectedOccurrences: [], warning: 'Earlier records remain Standard; account balances stop representing cash from this date.' }
        : await Budget.previewConversion(scenario.id, chosen.id, effective.value);
      if (!await confirmDialog(`Convert ${chosen.name} from ${effective.value}? ${preview.affectedOccurrences.length} future occurrences reference this account. ${preview.warning} Existing records will not be rewritten.`)) return;
      if (draft) { chosen.behavior = 'virtual'; chosen.behaviorEffectiveDate = effective.value; }
      else await Budget.convertAccount(scenario.id, chosen.id, effective.value);
      await refreshed();
    });
    const behaviorNote = el('p', 'Choose an account to inspect its current behavior.', convert);
    if (inline) {
      conversion.hidden = true;
      behavior.addEventListener('change', () => { conversion.hidden = behavior.value !== 'virtual'; effective.parentElement.hidden = behavior.value !== 'virtual'; });
      behaviorNote.textContent = currentAccount.behavior === 'virtual'
        ? 'Virtual allocations summarize linked spending, not extra cash. Earlier Standard history is retained.'
        : 'Standard accounts use ordinary transaction balances. Choose Virtual to use this account as a budget envelope.';
    } else account.addEventListener('change', () => {
      const row = scenario.accounts.find((entry) => Number(entry.id) === Number(account.value));
      behaviorNote.textContent = row ? `${row.name}: ${row.behavior === 'virtual' ? `Virtual from ${row.behaviorEffectiveDate || row.openDate}` : 'Standard'}` : 'Choose an account to inspect its current behavior.';
    });

    if (draft) {
      button(conversionRow, 'Repair behavior date', async () => {
        const chosen = scenario.accounts.find(row => Number(row.id) === Number(account.value));
        if (!chosen || chosen.behavior !== 'virtual') throw new Error('Choose the Virtual account whose date needs correction.');
        chosen.behaviorEffectiveDate = effective.value; await refreshed();
      });
      button(conversionRow, 'Confirm Standard behavior', async () => {
        const chosen = scenario.accounts.find(row => Number(row.id) === Number(account.value));
        if (!chosen || ['standard', 'virtual'].includes(chosen.behavior)) throw new Error('This repair is only for an unknown behavior value.');
        chosen.behavior = 'standard'; await refreshed();
      });
      const advanced = el('details', '', body); el('summary', 'Advanced configuration repair', advanced);
      const raw = document.createElement('textarea'); raw.rows = 8; raw.style.width = '100%'; raw.value = JSON.stringify(scenario.virtualBudgetAllocations, null, 2);
      field(advanced, 'Raw Virtual allocation configuration', raw);
      button(advanced, 'Stage reviewed configuration', async () => {
        const value = JSON.parse(raw.value); if (!Array.isArray(value)) throw new Error('Allocation configuration must be an array.');
        scenario.virtualBudgetAllocations = value; await refreshed();
      });
      const variants = document.createElement('textarea'); variants.rows = 6; variants.style.width = '100%';
      variants.value = JSON.stringify((scenario.planning?.periodVariants || []).map(row => ({ id: row.id,
        virtualBudgetAllocations: row.virtualBudgetAllocations || [] })), null, 2);
      field(advanced, 'What-if budget configurations', variants);
      button(advanced, 'Stage reviewed what-if configuration', async () => {
        const values = JSON.parse(variants.value); if (!Array.isArray(values)) throw new Error('What-if configuration must be an array.');
        for (const value of values) {
          const entry = scenario.planning?.periodVariants?.find(row => row.id === value.id);
          if (!entry || !Array.isArray(value.virtualBudgetAllocations)) throw new Error('Each entry must identify an existing snapshot and an allocation array.');
          entry.virtualBudgetAllocations = value.virtualBudgetAllocations;
        }
        await refreshed();
      });
    }

    if (inline && currentAccount.behavior !== 'virtual') return;

    const allEntries = Array.isArray(scenario.virtualBudgetAllocations) ? scenario.virtualBudgetAllocations : [];
    const entries = inline ? allEntries.filter(row => Number(row.virtualAccountId) === Number(accountId)) : allEntries;
    if (inline) el('h4', 'Budget period', body);
    const selected = entries.find((entry) => String(entry.id) === selectedId);
    const chooser = field(body, 'Period allocation', select([['', 'New allocation'], ...entries.map((entry) => [entry.id,
      `${scenario.accounts.find((row) => Number(row.id) === Number(entry.virtualAccountId))?.name || entry.virtualAccountId} · ${entry.startDate} – ${entry.endDate}${entry.closed ? ' · Closed' : ''}`])], selectedId));
    chooser.addEventListener('change', () => { selectedId = chooser.value; render(); });
    const config = el('section', '', body); const fields = el('div', '', config); fields.className = 'virtual-budget-fields';
    const virtual = inline ? { value: String(accountId) } : field(fields, 'Virtual account', pickers.create({ label: 'Virtual account', selectedId: selected?.virtualAccountId, allowCreate: !draft }));
    const funding = field(fields, 'Funding parent', pickers.create({ label: 'Funding parent', selectedId: selected?.fundingAccountId, allowCreate: !draft }));
    const from = field(fields, 'Budget from', input('date', selected?.startDate || startDate || scenario.timeframe?.startDate || ''));
    const to = field(fields, 'Budget through', input('date', selected?.endDate || endDate || scenario.timeframe?.endDate || ''));
    const mode = field(fields, 'Allowance mode', select([['fixed', 'Fixed limit'], ['calculated', 'Calculated from detail plans']], selected?.mode || 'fixed'));
    const allowance = field(fields, 'Fixed allowance', input('number', selected?.allowance ?? 0)); allowance.min = '0'; allowance.step = '0.01';
    const toggleMode = () => { allowance.disabled = mode.value === 'calculated'; }; mode.addEventListener('change', toggleMode); toggleMode();
    let occurrences = [];
    const fundingSelect = field(config, 'Funding transaction', select([['', 'Choose funding transaction']]));
    const detailHost = el('div', '', config); detailHost.style.height = '260px';
    const checks = new Set(selected?.detailOccurrenceKeys || []);
    const summary = el('p', '', config); summary.setAttribute('role', 'status');
    async function refreshSources() {
      const current = ++generation;
      try {
        occurrences = resolveBaseScenarioOccurrences({ scenario, startDate: from.value, endDate: to.value }).occurrences;
      } catch (error) { summary.textContent = error.message; return; }
      const previousFunding = fundingSelect.value;
      fundingSelect.replaceChildren();
      [['', 'Choose funding transaction'], ...occurrences.filter((row) =>
        Number(row.primaryAccountId) === Number(funding.value) && Number(row.secondaryAccountId) === Number(virtual.value) && row.transactionTypeId === 2)
        .map((row) => [row.occurrenceKey, `${row.scheduledDate} · ${row.description || 'Allocation'} · ${formatCurrency(row.plannedAmount)}`])]
        .forEach(([value, label]) => { const option = document.createElement('option'); option.value = value; option.textContent = label; fundingSelect.append(option); });
      fundingSelect.value = [...fundingSelect.options].some(option => option.value === previousFunding) && previousFunding
        ? previousFunding : selected?.fundingOccurrenceKey || '';
      const rows = occurrences.filter((row) => Number(row.primaryAccountId) === Number(virtual.value) &&
        scenario.accounts.find((account) => Number(account.id) === Number(row.secondaryAccountId))?.behavior !== 'virtual');
      table?.destroy();
      try {
      const nextTable = await createGrid(detailHost, { data: rows, index: 'occurrenceKey', layout: 'fitDataStretch', responsiveLayout: false, height: '260px', columns: [
        { title: 'Include', width: 75, headerSort: false, formatter: (cell) => {
          const check = input('checkbox'); check.checked = checks.has(cell.getRow().getData().occurrenceKey);
          check.setAttribute('aria-label', `Include ${cell.getRow().getData().description || cell.getRow().getData().occurrenceKey}`);
          check.addEventListener('change', () => { const key = cell.getRow().getData().occurrenceKey; check.checked ? checks.add(key) : checks.delete(key); }); return check;
        } }, { title: 'Date', field: 'scheduledDate', minWidth: 110 }, { title: 'Description', field: 'description', minWidth: 200, headerFilter: 'input' },
        { title: 'Plan', field: 'plannedAmount', minWidth: 120, sorter: 'number', formatter: cell => formatCurrency(cell.getValue() || 0) },
        { title: 'Actual', field: 'actualAmount', minWidth: 120, sorter: 'number', formatter: cell => cell.getValue() == null ? '—' : formatCurrency(cell.getValue()) },
        { title: 'Status', field: 'status', minWidth: 100 }
      ] });
      if (current !== generation || !detailHost.isConnected) { nextTable.destroy(); return; }
      table = nextTable;
      } catch (error) { summary.textContent = error.message; return; }
      const missing = [...checks].filter((value) => !rows.some((row) => row.occurrenceKey === value));
      summary.textContent = missing.length ? `${missing.length} stale detail links. Select replacements, then remove stale links below.` : 'Select the transactions whose planned and actual totals should roll up.';
      if (selected) {
        try { const result = resolveScenarioVirtualBudgets({ scenario, startDate: from.value, endDate: to.value }).budgets.find((row) => row.allocationId === selected.id);
          if (result) summary.textContent += ` Allowance ${formatCurrency(result.currentAllowance)} · Spent ${formatCurrency(result.actualSpending)} · Remaining ${formatCurrency(result.remainingAllowance)} · Forecast ${formatCurrency(result.forecastAmount)}.`;
        } catch (_) { /* Broken links are editable here, not hidden. */ }
      }
    }
    [...(inline ? [] : [virtual]), funding, from, to].forEach((control) => control.addEventListener('change', refreshSources));
    const actions = el('div', '', config); actions.className = 'modal-footer';
    if (!draft) button(actions, 'Create funding transaction', async () => {
      if (fundingSelect.options.length > 1) throw new Error('Choose an existing funding transaction instead of creating a duplicate.');
      if (!Number(virtual.value) || !Number(funding.value)) throw new Error('Choose the Virtual account and its funding parent first.');
      const { createManualOccurrence } = await import('../../../app/managers/occurrence-manager.js');
      await createManualOccurrence(scenario.id, { primaryAccountId: Number(funding.value), secondaryAccountId: Number(virtual.value),
        transactionTypeId: 2, scheduledDate: from.value, plannedAmount: Number(allowance.value), status: 'planned',
        description: 'Virtual budget allocation' });
      scenario = structuredClone(await getScenario(scenario.id));
      await refreshSources();
      if (fundingSelect.options.length === 2) fundingSelect.selectedIndex = 1;
    });
    button(actions, 'Include all displayed', () => { occurrences.filter((row) => Number(row.primaryAccountId) === Number(virtual.value) &&
      scenario.accounts.find((account) => Number(account.id) === Number(row.secondaryAccountId))?.behavior !== 'virtual').forEach((row) => checks.add(row.occurrenceKey)); refreshSources(); });
    button(actions, 'Remove stale links', () => { const valid = new Set(occurrences.map((row) => row.occurrenceKey));
      for (const value of checks) if (!valid.has(value)) checks.delete(value); refreshSources(); });
    button(actions, 'Save allocation', async () => {
      if (!draft && selected?.closed) throw new Error('Reopen this budget period before changing it.');
      const next = { ...selected, id: selected?.id || `virtual-${crypto.randomUUID()}`, virtualAccountId: Number(virtual.value),
        fundingAccountId: Number(funding.value), fundingOccurrenceKey: fundingSelect.value,
        startDate: from.value, endDate: to.value, mode: mode.value, allowance: Number(allowance.value),
        baselineAmount: selected?.baselineAmount ?? null, closed: selected?.closed ?? false, detailOccurrenceKeys: [...checks] };
      if (draft) {
        scenario.virtualBudgetAllocations = [...allEntries.filter((entry) => entry.id !== next.id), next];
        // Repairs in a checker draft may be staged one at a time. The outer
        // checker still blocks apply/export until every scenario validates.
      } else if (selected) {
        if (Number(virtual.value) !== Number(selected.virtualAccountId) || from.value !== selected.startDate || to.value !== selected.endDate) throw new Error('Keep the allocation account/window unchanged. Create a new allocation for another period.');
        await Budget.repair(scenario.id, selected.id, { fundingAccountId: next.fundingAccountId,
          fundingOccurrenceKey: next.fundingOccurrenceKey, detailOccurrenceKeys: next.detailOccurrenceKeys, mode: next.mode, allowance: next.allowance });
      } else await Budget.save(scenario.id, next);
      selectedId = next.id; await refreshed();
    });
    if (selected && !draft) {
      button(actions, 'Restore skipped funding', async () => {
        const { updateOccurrenceOnly } = await import('../../../app/managers/occurrence-manager.js');
        await updateOccurrenceOnly(scenario.id, selected.fundingOccurrenceKey, { status: 'planned' }); await refreshed();
      });
      button(actions, selected.closed ? 'Reopen' : 'Close period', async () => {
        await Budget.setClosed(scenario.id, selected.id, !selected.closed); await refreshed();
      });
      button(actions, 'Remove allocation', async () => { if (!await confirmDialog('Remove this allocation link? Transactions are retained. Captured history cannot be deleted.')) return;
        await Budget.remove(scenario.id, selected.id); selectedId = ''; await refreshed(); });
    }
    if (selected?.closed && !draft) {
      for (const control of fields.querySelectorAll('input, select')) control.disabled = true;
      fundingSelect.disabled = true;
      for (const action of actions.querySelectorAll('button')) if (action.textContent !== 'Reopen') action.disabled = true;
    }
    refreshSources();
    if (restoreFocus) modal.querySelector('input:not([disabled]), select:not([disabled]), button:not([disabled])')?.focus();
  }
  render(); return { close, destroy: dispose };
}

export function renderAccountVirtualSettings(options) {
  if (!options.container || options.accountId == null) throw new Error('An account editor is required.');
  return openVirtualAccountsModal(options);
}
