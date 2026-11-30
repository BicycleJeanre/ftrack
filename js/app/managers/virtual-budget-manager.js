// Transactional commands for Virtual allocations. They never copy child actuals
// into parent occurrence records; parent values remain derived from sources.
import * as Store from '../services/storage-service.js';
import { assertValidVirtualConfiguration } from '../../domain/queries/resolve-scenario-virtual-budgets.js';
import { resolveBaseScenarioOccurrences } from '../../domain/queries/resolve-scenario-occurrences.js';
import { markProjectionStale, dispatchPlanChanged } from './projection-freshness.js';

function findScenario(data, id) {
  const scenario = data.scenarios.find((entry) => Number(entry.id) === Number(id));
  if (!scenario) throw new Error('Scenario not found.');
  return scenario;
}

async function mutate(scenarioId, action) {
  const data = await Store.transaction(async (appData) => {
    const scenario = findScenario(appData, scenarioId);
    action(scenario);
    assertValidVirtualConfiguration(scenario);
    markProjectionStale(scenario, 'Virtual budget configuration changed');
    return appData;
  });
  dispatchPlanChanged(scenarioId);
  return data;
}

export async function save(scenarioId, allocation) {
  if (!allocation || !String(allocation.id || '').trim()) throw new Error('An allocation ID is required.');
  return mutate(scenarioId, (scenario) => {
    const entries = scenario.virtualBudgetAllocations || [];
    const existing = entries.find((entry) => String(entry.id) === String(allocation.id));
    if (existing?.closed) throw new Error('Reopen this allocation before changing it.');
    if (existing && ['virtualAccountId', 'fundingAccountId', 'startDate', 'endDate', 'fundingOccurrenceKey']
      .some((field) => existing[field] !== allocation[field])) {
      throw new Error('An existing allocation identity cannot be rewritten; create a new period allocation.');
    }
    const next = structuredClone(allocation);
    // A captured baseline is immutable; change the current allowance instead.
    if (existing?.baselineAmount != null) next.baselineAmount = existing.baselineAmount;
    scenario.virtualBudgetAllocations = [...entries.filter((entry) => String(entry.id) !== String(next.id)), next];
  });
}

export async function setClosed(scenarioId, allocationId, closed) {
  if (typeof closed !== 'boolean') throw new Error('Choose close or reopen explicitly.');
  return mutate(scenarioId, (scenario) => {
    const entry = scenario.virtualBudgetAllocations.find((row) => String(row.id) === String(allocationId));
    if (!entry) throw new Error('Virtual allocation not found.');
    entry.closed = closed;
  });
}

export async function remove(scenarioId, allocationId) {
  return mutate(scenarioId, (scenario) => {
    const entry = scenario.virtualBudgetAllocations.find((row) => String(row.id) === String(allocationId));
    if (!entry) throw new Error('Virtual allocation not found.');
    if (entry.closed || entry.baselineAmount != null) throw new Error('Reopen and retain captured allocation history rather than deleting it.');
    scenario.virtualBudgetAllocations = scenario.virtualBudgetAllocations.filter((row) => row !== entry);
    // Missing parent links or source references fail validation atomically.
  });
}

export async function convertAccount(scenarioId, accountId, effectiveDate) {
  return mutate(scenarioId, (scenario) => {
    const account = scenario.accounts.find((entry) => Number(entry.id) === Number(accountId));
    if (!account) throw new Error('Account not found.');
    if (account.behavior === 'virtual') throw new Error('This account already uses Virtual behavior.');
    if (typeof effectiveDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) ||
        !Number.isFinite(new Date(`${effectiveDate}T00:00:00Z`).valueOf()) ||
        new Date(`${effectiveDate}T00:00:00Z`).toISOString().slice(0, 10) !== effectiveDate) {
      throw new Error('Choose a valid effective budget-period start date.');
    }
    account.behavior = 'virtual';
    account.behaviorEffectiveDate = effectiveDate;
    // No starting balance, transaction, baseline, or actual is rewritten.
  });
}

export async function previewConversion(scenarioId, accountId, effectiveDate) {
  const scenario = findScenario(await Store.read(), scenarioId);
  const account = scenario.accounts.find((entry) => Number(entry.id) === Number(accountId));
  if (!account) throw new Error('Account not found.');
  const occurrences = resolveBaseScenarioOccurrences({ scenario, startDate: effectiveDate,
    endDate: scenario.timeframe?.endDate || effectiveDate }).occurrences;
  return { accountId: account.id, effectiveDate, priorHistoryPreserved: true,
    affectedOccurrences: occurrences.filter((entry) => Number(entry.primaryAccountId) === Number(accountId) ||
      Number(entry.secondaryAccountId) === Number(accountId)).map((entry) => ({ occurrenceKey: entry.occurrenceKey,
        scheduledDate: entry.scheduledDate, status: entry.status })),
    warning: 'The account stops representing a cash balance from this date. Configure period funding and detail links before using its budget.' };
}

export async function repair(scenarioId, allocationId, updates) {
  return mutate(scenarioId, (scenario) => {
    const entry = scenario.virtualBudgetAllocations.find((row) => String(row.id) === String(allocationId));
    if (!entry) throw new Error('Virtual allocation not found.');
    const previous = structuredClone(entry);
    const allowed = ['fundingOccurrenceKey', 'detailOccurrenceKeys', 'fundingAccountId', 'mode', 'allowance'];
    if (Object.keys(updates).some((field) => !allowed.includes(field))) throw new Error('Repair can only change allocation links and current settings.');
    Object.assign(entry, structuredClone(updates));
    entry.repairHistory = [...(entry.repairHistory || []), { at: new Date().toISOString(),
      previous: { fundingOccurrenceKey: previous.fundingOccurrenceKey,
        fundingAccountId: previous.fundingAccountId, detailOccurrenceKeys: previous.detailOccurrenceKeys,
        mode: previous.mode, allowance: previous.allowance } }];
  });
}

// Called inside occurrence commands: a newly entered purchase explicitly using
// the Virtual primary account joins that period. Existing unchecked details are
// not silently enrolled. Series revisions are relinked only by unique lineage.
export function refreshVirtualBudgetLinks(scenario, before) {
  for (const allocation of scenario.virtualBudgetAllocations || []) {
    const window = { startDate: allocation.startDate, endDate: allocation.endDate };
    const old = resolveBaseScenarioOccurrences({ scenario: before, ...window }).occurrences;
    const next = resolveBaseScenarioOccurrences({ scenario, ...window }).occurrences;
    const nextByKey = new Map(next.map((entry) => [entry.occurrenceKey, entry]));
    const oldFunding = old.find((entry) => entry.occurrenceKey === allocation.fundingOccurrenceKey);
    const newFunding = nextByKey.get(allocation.fundingOccurrenceKey);
    if (oldFunding && newFunding && (newFunding.status === 'actual' && oldFunding.status !== 'actual' ||
        newFunding.actualAmount !== oldFunding.actualAmount ||
        JSON.stringify(newFunding.lineItems) !== JSON.stringify(oldFunding.lineItems))) {
      throw new Error('Allocation actuals are derived. Edit its detail transactions or use Virtual budgets to close/reopen it.');
    }
    const lineage = (entry, source) => {
      const rule = source.transactions?.find((row) => Number(row.id) === Number(entry?.sourceTransactionId));
      return rule?.seriesRootId ?? rule?.id ?? null;
    };
    const relink = (value) => {
      if (nextByKey.has(value)) return value;
      const oldEntry = old.find((entry) => entry.occurrenceKey === value);
      const root = lineage(oldEntry, before);
      const candidates = root ? next.filter((entry) => lineage(entry, scenario) === root) : [];
      if (candidates.length === 1) return candidates[0].occurrenceKey;
      return value; // Validation blocks uncertain relinks with a repairable issue.
    };
    allocation.fundingOccurrenceKey = relink(allocation.fundingOccurrenceKey);
    const revisedFunding = nextByKey.get(allocation.fundingOccurrenceKey);
    // Follow edits to the underlying recurring funding plan unless this period
    // has an explicit different allowance. Period-specific overrides remain so.
    if (allocation.mode === 'fixed' && oldFunding && revisedFunding &&
        Number(allocation.allowance) === Number(oldFunding.plannedAmount) &&
        Number(oldFunding.plannedAmount) !== Number(revisedFunding.plannedAmount)) {
      allocation.allowance = Number(revisedFunding.plannedAmount);
    }
    allocation.detailOccurrenceKeys = allocation.detailOccurrenceKeys.map(relink).filter((value) => {
      if (nextByKey.has(value)) return true;
      const previous = old.find((entry) => entry.occurrenceKey === value);
      // Explicit permanent deletion of a manual occurrence also deletes its
      // allocation membership. A missing generated rule remains an error.
      return !(previous && !previous.sourceTransactionId &&
        !scenario.transactionOccurrences?.some((row) => row.occurrenceKey === value));
    });
    const oldKeys = new Set(old.map((entry) => entry.occurrenceKey));
    for (const entry of next) {
      if (oldKeys.has(entry.occurrenceKey) || Number(entry.primaryAccountId) !== Number(allocation.virtualAccountId)) continue;
      const secondary = scenario.accounts.find((account) => Number(account.id) === Number(entry.secondaryAccountId));
      if (secondary && secondary.behavior !== 'virtual' && !allocation.detailOccurrenceKeys.includes(entry.occurrenceKey)) {
        allocation.detailOccurrenceKeys.push(entry.occurrenceKey);
      }
    }
  }
  assertValidVirtualConfiguration(scenario);
}
