import { resolveBaseScenarioOccurrences as resolveScenarioOccurrences, decorateVirtualBudgetOccurrences } from './resolve-scenario-occurrences.js';
import { resolveVirtualBudgets, validateVirtualBudgets } from '../calculations/virtual-budget.js';

/**
 * Read-only integration boundary for dashboards, projections and agent queries.
 * Allocations remain explicit input until the persisted schema/command phase;
 * this query cannot enable behavior by saving unvalidated experimental fields.
 * Always resolves whole budget windows, even when the caller displays a subset.
 */
export function resolveScenarioVirtualBudgets({
  scenario, allocations = scenario?.virtualBudgetAllocations ?? [], startDate, endDate, asOfDate = null, lookupData = null
} = {}) {
  // Use the canonical resolver's date validation even for an empty allocation
  // set, keeping this query's public window contract identical to other queries.
  const requested = resolveScenarioOccurrences({ scenario, startDate, endDate, asOfDate, lookupData });
  const issues = validateVirtualBudgets({ accounts: scenario?.accounts || [], allocations });
  if (issues.length) {
    const error = new Error('Virtual budget configuration failed validation.');
    error.code = 'invalid-virtual-budget';
    error.issues = issues;
    throw error;
  }
  const selected = allocations.filter((allocation) => allocation.startDate <= endDate && allocation.endDate >= startDate);
  const resolvedByWindow = new Map();
  const diagnostics = [];
  const budgets = [];
  selected.forEach((allocation) => {
    const windowKey = `${allocation.startDate}/${allocation.endDate}`;
    if (resolvedByWindow.has(windowKey)) return;
    const window = resolveScenarioOccurrences({ scenario, startDate: allocation.startDate,
      endDate: allocation.endDate, asOfDate, lookupData });
    const windowAllocations = selected.filter((candidate) => candidate.startDate === allocation.startDate && candidate.endDate === allocation.endDate);
    budgets.push(...resolveVirtualBudgets({ accounts: scenario?.accounts || [],
      allocations: windowAllocations, occurrences: window.occurrences }));
    diagnostics.push(...window.diagnostics);
    resolvedByWindow.set(windowKey, true);
  });
  return {
    // Ordinary occurrences are deliberately not replaced by summary rows here.
    // Financial posting integration must consume the explicit provenance and
    // produce funding effects once, rather than summing parent and child rows.
    occurrences: requested.occurrences,
    budgets,
    diagnostics: selected.length ? diagnostics : requested.diagnostics
  };
}

export function assertValidVirtualConfiguration(scenario) {
  const allocations = scenario.virtualBudgetAllocations ?? [];
  const issues = validateVirtualBudgets({ accounts: scenario.accounts, allocations });
  if (issues.length) {
    const error = new Error(issues.map((entry) => entry.message).join(' '));
    error.issues = issues;
    throw error;
  }
  if (!allocations.length) return;
  const startDate = allocations.map((entry) => entry.startDate).sort()[0];
  const endDate = allocations.map((entry) => entry.endDate).sort().at(-1);
  const result = resolveScenarioVirtualBudgets({ scenario, allocations, startDate, endDate });
  allocations.forEach((allocation) => {
    const funding = result.occurrences.find((entry) => entry.occurrenceKey === allocation.fundingOccurrenceKey);
    if (!funding || Number(funding.primaryAccountId) !== Number(allocation.fundingAccountId) ||
        Number(funding.secondaryAccountId) !== Number(allocation.virtualAccountId) ||
        funding.transactionTypeId !== 2 || funding.scheduledDate < allocation.startDate || funding.scheduledDate > allocation.endDate) {
      throw new Error(`Allocation ${allocation.id} needs a Money Out funding transaction in its reporting period.`);
    }
    if (funding.status === 'skipped' && result.budgets.find((entry) => entry.allocationId === allocation.id).actualSpending !== 0) {
      throw new Error('A funding allocation with linked spending cannot be skipped; reopen or correct its detail.');
    }
  });
}

// A period what-if overrides only its own sources. Details outside the display
// slice remain available when a salary-window allocation spans calendar months.
export function resolveVariantVirtualBudgets(scenario, variant) {
  const allocations = (variant.virtualBudgetAllocations ?? scenario.virtualBudgetAllocations ?? []).filter(entry => entry.startDate <= variant.endDate && entry.endDate >= variant.startDate);
  if (!allocations.length) return { occurrences: variant.occurrences || [], diagnostics: [] };
  const startDate = [variant.startDate, ...allocations.map(entry => entry.startDate)].sort()[0];
  const endDate = [variant.endDate, ...allocations.map(entry => entry.endDate)].sort().at(-1);
  const base = resolveScenarioOccurrences({ scenario, startDate, endDate }).occurrences;
  const visible = new Set((variant.occurrences || []).map(entry => entry.occurrenceKey));
  const merged = new Map(base.filter(entry => entry.scheduledDate < variant.startDate || entry.scheduledDate > variant.endDate || visible.has(entry.occurrenceKey))
    .map(entry => [entry.occurrenceKey, entry]));
  for (const entry of variant.occurrences || []) merged.set(entry.occurrenceKey, entry);
  const configs = allocations.map(entry => ({ ...entry, detailOccurrenceKeys: [...new Set([
    ...entry.detailOccurrenceKeys.filter(key => merged.has(key)),
    ...(variant.occurrences || []).filter(row => row.variantOrigin === 'manual' &&
      Number(row.primaryAccountId) === Number(entry.virtualAccountId) && row.scheduledDate >= entry.startDate && row.scheduledDate <= entry.endDate &&
      scenario.accounts.find(account => Number(account.id) === Number(row.secondaryAccountId))?.behavior !== 'virtual').map(row => row.occurrenceKey)
  ])] }));
  const result = decorateVirtualBudgetOccurrences({ scenario, allocations: configs, occurrences: [...merged.values()] });
  return { ...result, occurrences: result.occurrences.filter(entry => visible.has(entry.occurrenceKey)) };
}
