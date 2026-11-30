import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDefaultAppData, sanitizeAppDataForWrite } from '../../js/shared/app-data-utils.js';
import { resolveScenarioOccurrences } from '../../js/domain/queries/resolve-scenario-occurrences.js';
import { resolveVariantVirtualBudgets } from '../../js/domain/queries/resolve-scenario-virtual-budgets.js';
import { generateProjectionsForScenario } from '../../js/domain/calculations/projection-engine.js';
import { calculateResolvedOccurrenceTotals } from '../../js/ui/transforms/data-aggregators.js';
import { computeNav, buildProjectionsIndex, computeMoneyTotalsFromTransactions } from '../../js/domain/utils/fund-utils.js';
import { runAgentEngine } from '../../js/app/services/agent-engine.js';
import { analyzeAppDataUpgrade } from '../../js/app/services/data-upgrade-service.js';
import * as Store from '../../js/app/services/storage-service.js';
import * as Occurrence from '../../js/app/managers/occurrence-manager.js';
import * as Variant from '../../js/app/managers/period-variant-manager.js';
import { retainStatement } from '../../js/app/services/statement-service.js';
import { STATEMENT_HEADERS } from '../../js/shared/statement-utils.js';

const lookup = JSON.parse(readFileSync(new URL('../../assets/lookup-data.json', import.meta.url), 'utf8'));
globalThis.fetch = async () => ({ text: async () => JSON.stringify(lookup) });
const window = { startDate: '2026-11-01', endDate: '2026-11-30' };
function seed(nested = false) {
  const data = createDefaultAppData();
  const row = (id, primary, secondary, plan, actual = null) => ({ id, occurrenceKey: `occurrence:${id}`,
    primaryAccountId: primary, secondaryAccountId: secondary, transactionTypeId: 2,
    origin: 'manual', scheduledDate: '2026-11-05', plannedAmount: plan,
    status: actual == null ? 'planned' : 'actual', actualAmount: actual, actualDate: actual == null ? null : '2026-11-05' });
  const allocation = { id: 'running', virtualAccountId: 2, fundingAccountId: 1,
    fundingOccurrenceKey: 'occurrence:1', ...window, mode: 'fixed', allowance: 2000,
    baselineAmount: 2000, closed: false, detailOccurrenceKeys: nested ? [] : ['occurrence:2'] };
  data.scenarios = [{ id: 1, version: 1, name: 'Synthetic integration', timeframe: { ...window, periodTypeId: 3 },
    accounts: [1, 2, 3, ...(nested ? [4] : [])].map((id) => ({ id, name: `Synthetic ${id}`, type: id === 3 ? 5 : 1,
      currency: 1, startingBalance: id === 1 ? 5000 : 0, openDate: '2026-01-01',
      behavior: id === 2 || id === 4 ? 'virtual' : 'standard',
      ...(id === 2 || id === 4 ? { behaviorEffectiveDate: '2026-11-01', periodicChange: {
        value: 10, changeMode: 1, changeType: 2, ratePeriod: 3 } } : {}) })),
    transactions: [], transactionOccurrences: [row(1, 1, 2, 2000), row(2, nested ? 4 : 2, 3, 500, 650),
      ...(nested ? [row(3, 2, 4, 1000)] : [])],
    virtualBudgetAllocations: [allocation, ...(nested ? [{ ...allocation, id: 'child', virtualAccountId: 4,
      fundingAccountId: 2, fundingOccurrenceKey: 'occurrence:3', allowance: 1000, baselineAmount: 1000,
      detailOccurrenceKeys: ['occurrence:2'] }] : [])] }];
  return sanitizeAppDataForWrite(data);
}
function memory(data) {
  const values = new Map([[Store.STORAGE_KEY, JSON.stringify(data)]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) } });
}

test('canonical timeline and all-account totals include parent actual and remaining commitment once', () => {
  for (const nested of [false, true]) {
    const scenario = seed(nested).scenarios[0];
    const result = resolveScenarioOccurrences({ scenario, ...window });
    const parent = result.occurrences.find((row) => row.occurrenceKey === 'occurrence:1');
    assert.equal(parent.actualAmount, 650); assert.equal(parent.status, 'planned');
    assert.equal(parent.remainingCommitmentAmount, 1350);
    const totals = calculateResolvedOccurrenceTotals(result.occurrences);
    assert.equal(totals.actualExpenses, 650);
    assert.equal(totals.currentPlannedExpenses, 2000);
    assert.equal(totals.remainingCommitments, -1350);
    assert.equal(totals.forecastNet, -2000);
  }
});

test('projections charge root funding once, exclude Virtual cash/interest and preserve NAV', async () => {
  const scenario = seed(true).scenarios[0];
  const rows = await generateProjectionsForScenario(scenario, {}, lookup);
  assert.equal(rows.find((row) => row.accountId === 1).balance, 3000);
  for (const id of [2, 4]) {
    const virtual = rows.find((row) => row.accountId === id);
    assert.equal(virtual.balance, 0); assert.equal(virtual.interest, 0); assert.equal(virtual.isCashBalance, false);
  }
  assert.equal(computeNav({ accounts: scenario.accounts, projectionsIndex: buildProjectionsIndex(rows) }).nav, 3000);
  scenario.virtualBudgetAllocations[0].closed = true;
  const closed = await generateProjectionsForScenario(scenario, {}, lookup);
  assert.equal(closed.find((row) => row.accountId === 1).balance, 4350);
});

test('new purchases join their selected Virtual primary; line edits refresh all ancestors without closing', async () => {
  memory(seed(true));
  await Occurrence.updateActualOccurrence(1, 'occurrence:2', { actualAmount: 200,
    lineItems: [{ id: 'one', date: '2026-11-05', description: 'Synthetic line', amount: 200 }] });
  let scenario = (await Store.read()).scenarios[0];
  assert.equal(resolveScenarioOccurrences({ scenario, ...window }).virtualBudgets[0].actualSpending, 200);
  await Occurrence.createManualOccurrence(1, { primaryAccountId: 4, secondaryAccountId: 3, transactionTypeId: 2,
    scheduledDate: '2026-11-10', plannedAmount: 50, status: 'actual', actualAmount: 50, actualDate: '2026-11-10' });
  scenario = (await Store.read()).scenarios[0];
  const result = resolveScenarioOccurrences({ scenario, ...window });
  assert.equal(result.virtualBudgets[0].actualSpending, 250);
  assert.ok(scenario.virtualBudgetAllocations.every((entry) => !entry.closed));
  await assert.rejects(() => Occurrence.markActual(1, 'occurrence:1', { actualAmount: 99, actualDate: '2026-11-05' }), /derived/);
});

test('agent has the same summary and close/reopen commands, without changing input', async () => {
  const data = seed(); const original = structuredClone(data);
  const summary = await runAgentEngine(data, { kind: 'read', resource: 'virtualBudgets', scenarioId: 1, ...window });
  assert.equal(summary.budgets[0].actualSpending, 650);
  const next = await runAgentEngine(data, { kind: 'prepare', operations: [
    { operation: 'virtual.close', args: [1, 'running', true] }
  ] });
  assert.equal(next.applicable, true); assert.equal(next.data.scenarios[0].virtualBudgetAllocations[0].closed, true);
  assert.deepEqual(data, original);
});

test('checker reviewed repairs compare to original source rather than hiding changes', () => {
  const original = seed(); original.scenarios[0].virtualBudgetAllocations[0].detailOccurrenceKeys = ['missing'];
  const reviewed = seed();
  const result = analyzeAppDataUpgrade(original, { sourceKind: 'file', reviewedData: reviewed });
  assert.equal(result.canApply, true);
  assert.ok(result.changes.some((change) => change.path.includes('detailOccurrenceKeys')));
  assert.equal(original.scenarios[0].virtualBudgetAllocations[0].detailOccurrenceKeys[0], 'missing');
});

test('period what-if recomputes rollups without modifying live accounts or allocations', () => {
  const scenario = seed().scenarios[0]; const original = structuredClone(scenario);
  const variant = { ...window, occurrences: resolveScenarioOccurrences({ scenario, ...window }).occurrences };
  variant.occurrences.find(row => row.occurrenceKey === 'occurrence:2').actualAmount = 100;
  const result = resolveVariantVirtualBudgets(scenario, variant);
  assert.equal(result.virtualBudgets[0].actualSpending, 100);
  assert.equal(result.occurrences.find(row => row.occurrenceKey === 'occurrence:1').actualAmount, 100);
  assert.deepEqual(scenario, original);
});

test('refunds exceeding purchases credit funding once and remain signed in totals', async () => {
  const scenario = seed().scenarios[0];
  scenario.virtualBudgetAllocations[0].closed = true;
  const refund = scenario.transactionOccurrences[1]; refund.transactionTypeId = 1; refund.actualAmount = 100;
  const result = resolveScenarioOccurrences({ scenario, ...window });
  const totals = calculateResolvedOccurrenceTotals(result.occurrences);
  assert.equal(totals.actualNet, 100); assert.equal(totals.forecastNet, 100);
  const projections = await generateProjectionsForScenario(scenario, {}, lookup);
  assert.equal(projections.find(row => row.accountId === 1).balance, 5100);
  const flows = computeMoneyTotalsFromTransactions({ scenario, accounts: scenario.accounts });
  assert.equal(flows.moneyIn, 100); assert.equal(flows.moneyOut, 0);
});

test('snapshot allowance commands and round-trips are isolated from live configuration', async () => {
  const data = seed(); memory(data);
  const created = await Variant.create(1, { name: 'Alternative budget', periodType: 'Month', periodId: '2026-11',
    ...window, occurrences: resolveScenarioOccurrences({ scenario: data.scenarios[0], ...window }).occurrences });
  await Variant.updateVirtualBudget(1, created.variant.id, 'running', { mode: 'fixed', allowance: 3000 });
  const scenario = (await Store.read()).scenarios[0];
  assert.equal(scenario.virtualBudgetAllocations[0].allowance, 2000);
  const variant = scenario.planning.periodVariants[0];
  assert.equal(variant.virtualBudgetAllocations[0].allowance, 3000);
  assert.equal(resolveVariantVirtualBudgets(scenario, variant).virtualBudgets[0].currentAllowance, 3000);
});

test('statement reconciliation into a Virtual primary updates its funding actual automatically', async () => {
  memory(seed());
  const row = [1, 'synthetic-bank', '2026-11-10', '2026-11-10 12:00', 'Synthetic purchase', 'Synthetic purchase',
    'Expenses', 'Shopping', '', '-100.00', '', '900.00'];
  const csv = STATEMENT_HEADERS.join(',') + '\n' + row.join(',');
  const id = await retainStatement(1, 'synthetic.csv', csv);
  await Occurrence.applyStatementDecisions(1, id, [{ index: 0, action: 'line', primaryAccountId: 2, secondaryAccountId: 3,
    period: { id: '2026-11', type: 'Month', ...window }, occurrenceKey: 'occurrence:2', expectedAmount: 500, expectedActualAmount: 650 }]);
  const scenario = (await Store.read()).scenarios[0];
  const budget = resolveScenarioOccurrences({ scenario, ...window }).virtualBudgets[0];
  assert.equal(budget.actualSpending, 750); assert.equal(budget.remainingCommitments, 1250);
});

test('overdue partial allocations carry commitments, not prior actuals, into a later window', async () => {
  const scenario = seed().scenarios[0];
  const result = resolveScenarioOccurrences({ scenario, startDate: '2026-12-01', endDate: '2026-12-31',
    asOfDate: '2026-12-01', openCommitmentStartDate: '2026-11-01' });
  const parent = result.occurrences.find(row => row.occurrenceKey === 'occurrence:1');
  assert.equal(parent.virtualActualAmount, 0); assert.equal(parent.forecastAmount, 1350);
  const rows = await generateProjectionsForScenario(scenario, { startDate: '2026-12-01', endDate: '2026-12-31',
    asOfDate: '2026-12-01', openCommitmentStartDate: '2026-11-01' }, lookup);
  assert.equal(rows.find(row => row.accountId === 1).balance, 3650);
  scenario.virtualBudgetAllocations[0].closed = true;
  const closed = await generateProjectionsForScenario(scenario, { startDate: '2026-12-01', endDate: '2026-12-31',
    asOfDate: '2026-12-01', openCommitmentStartDate: '2026-11-01' }, lookup);
  assert.equal(closed.find(row => row.accountId === 1).balance, 5000);
});

test('a delayed bank posting remains actual spending in its scheduled budget period', () => {
  const scenario = seed().scenarios[0]; scenario.transactionOccurrences[1].actualDate = '2026-12-03';
  const parent = resolveScenarioOccurrences({ scenario, ...window }).occurrences.find(row => row.occurrenceKey === 'occurrence:1');
  assert.equal(parent.virtualActualAmount, 650);
});

test('recurring detail revisions retain rollup links and funding edits preserve explicit overrides', async () => {
  const data = seed(); const scenario = data.scenarios[0];
  scenario.transactionOccurrences = scenario.transactionOccurrences.filter(row => row.id === 1);
  scenario.transactions = [{ id: 10, primaryAccountId: 2, secondaryAccountId: 3, transactionTypeId: 2,
    amount: 500, effectiveDate: '2026-11-05', recurrence: { recurrenceType: 4, startDate: '2026-11-05', dayOfMonth: 5, interval: 1 } }];
  scenario.virtualBudgetAllocations[0].mode = 'calculated';
  scenario.virtualBudgetAllocations[0].detailOccurrenceKeys = ['tx:10|date:2026-11-05|role:none'];
  memory(data);
  await Occurrence.updateThisAndFuture(1, 'tx:10|date:2026-11-05|role:none', { amount: 700 });
  const changed = (await Store.read()).scenarios[0];
  assert.equal(resolveScenarioOccurrences({ scenario: changed, ...window }).virtualBudgets[0].currentAllowance, 700);
  memory(seed());
  await Occurrence.updateOccurrenceOnly(1, 'occurrence:1', { plannedAmount: 3000 });
  assert.equal((await Store.read()).scenarios[0].virtualBudgetAllocations[0].allowance, 3000);
  const override = seed(); override.scenarios[0].virtualBudgetAllocations[0].allowance = 2200; memory(override);
  await Occurrence.updateOccurrenceOnly(1, 'occurrence:1', { plannedAmount: 3000 });
  assert.equal((await Store.read()).scenarios[0].virtualBudgetAllocations[0].allowance, 2200);
});
