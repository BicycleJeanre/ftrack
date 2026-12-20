import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDefaultAppData, sanitizeAppDataForWrite } from '../../js/shared/app-data-utils.js';
import * as Store from '../../js/app/services/storage-service.js';
import * as Payments from '../../js/app/managers/occurrence-manager.js';
import { resolveScenarioOccurrences } from '../../js/domain/queries/resolve-scenario-occurrences.js';
import { resolveScenarioVirtualBudgets } from '../../js/domain/queries/resolve-scenario-virtual-budgets.js';
import { calculateResolvedOccurrenceTotals } from '../../js/ui/transforms/data-aggregators.js';
import { generateProjectionsForScenario } from '../../js/domain/calculations/projection-engine.js';
import { outstandingPayment } from '../../js/shared/payment-utils.js';
import { validateAppData } from '../../js/app/services/validation-service.js';
import { migrateAppData } from '../../js/shared/migration-utils.js';
import { encodeCloudSnapshot, decodeCloudSnapshot } from '../../js/app/services/cloud-snapshot-codec.js';
import { retainStatement } from '../../js/app/services/statement-service.js';
import { STATEMENT_HEADERS } from '../../js/shared/statement-utils.js';
import { statementAmountMatches } from '../../js/shared/statement-workflow-utils.js';
import { runAgentEngine } from '../../js/app/services/agent-engine.js';
import * as Variants from '../../js/app/managers/period-variant-manager.js';

const memory = new Map();
globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
const lookup = JSON.parse(readFileSync(new URL('../../assets/lookup-data.json', import.meta.url)));
const window = { startDate: '2026-01-01', endDate: '2026-03-31' };
const seed = () => sanitizeAppDataForWrite({ ...createDefaultAppData(), scenarios: [{
  id: 1, version: 1, name: 'Synthetic partial payment', timeframe: { ...window, periodTypeId: 3 },
  accounts: [1, 2, 3].map(id => ({ id, name: `Synthetic ${id}`, type: id === 2 ? 5 : 1,
    currency: 1, startingBalance: id === 1 ? 2000 : 0, openDate: window.startDate })),
  transactions: [], transactionOccurrences: [{ id: 1, occurrenceKey: 'occurrence:1', origin: 'manual',
    status: 'planned', scheduledDate: '2026-01-10', primaryAccountId: 1, secondaryAccountId: 2,
    transactionTypeId: 2, plannedAmount: 1000, description: 'Synthetic bill' }]
}] });
const read = async () => (await Store.read()).scenarios[0];
const resolved = scenario => resolveScenarioOccurrences({ scenario, ...window }).occurrences;

test('recording an open actual keeps only its unpaid remainder committed, for either money direction', async () => {
  for (const direction of [1, 2]) {
    const data = seed(); data.scenarios[0].transactionOccurrences[0].transactionTypeId = direction;
    await Store.write(data);
    await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false });
    const s = await read(), [o] = resolved(s), totals = calculateResolvedOccurrenceTotals([o]);
    assert.equal(o.actualAmount, 400); assert.equal(o.remainingCommitmentAmount, 600); assert.equal(o.forecastAmount, 1000);
    assert.equal(totals.actualNet, direction === 1 ? 400 : -400);
    assert.equal(totals.remainingCommitments, direction === 1 ? 600 : -600);
    assert.equal(totals.forecastNet, direction === 1 ? 1000 : -1000);
    assert.equal(s.baselinePeriods.length, 0);
    assert.equal(validateAppData(await Store.read()).isValid, true);
  }
});

test('completion, reopening, underpayment and overpayment are deliberate and retain recorded actuals', async () => {
  await Store.write(seed());
  await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-01-12' });
  assert.equal(outstandingPayment(resolved(await read())[0]), 0);
  await Payments.updateActualOccurrence(1, 'occurrence:1', { paymentComplete: false });
  assert.equal(outstandingPayment(resolved(await read())[0]), 600);
  await Payments.markActual(1, 'occurrence:1', { paymentComplete: true });
  assert.equal(resolved(await read())[0].actualAmount, 400);
  assert.equal(resolved(await read())[0].actualDate, '2026-01-12');
  await Payments.updateActualOccurrence(1, 'occurrence:1', { paymentComplete: true });
  assert.equal(resolved(await read())[0].actualAmount, 400);
  assert.equal(resolved(await read())[0].forecastAmount, 400);
  await Payments.updateActualOccurrence(1, 'occurrence:1', { actualAmount: 1200, paymentComplete: false });
  assert.equal(outstandingPayment(resolved(await read())[0]), 0);
  assert.equal(resolved(await read())[0].forecastAmount, 1200);
});

test('new manual partials can carry a plan; promotion uses the full plan rather than the first instalment', async () => {
  const data = seed(); data.scenarios[0].transactionOccurrences = []; await Store.write(data);
  const created = await Payments.createManualOccurrence(1, { primaryAccountId: 1, secondaryAccountId: 2, transactionTypeId: 2,
    scheduledDate: '2026-01-10', status: 'actual', actualAmount: 200, plannedAmount: 1000, paymentComplete: false });
  const key = created.occurrence.occurrenceKey;
  assert.equal(outstandingPayment(resolved(await read())[0]), 800);
  await Payments.promoteOccurrenceToRecurring(1, key, { recurrence: { recurrenceType: 4, startDate: '2026-01-10', dayOfMonth: 10, interval: 1, endDate: null } });
  assert.equal((await read()).transactions[0].amount, 1000);
});

test('a recurring instalment stays open without duplicating its generated plan or changing later periods', async () => {
  const data = seed(), s = data.scenarios[0]; s.transactionOccurrences = [];
  s.transactions = [{ id: 10, primaryAccountId: 1, secondaryAccountId: 2, transactionTypeId: 2, amount: 1000,
    status: { name: 'planned' }, recurrence: { recurrenceType: 4, startDate: '2026-01-10', endDate: '2026-03-31', dayOfMonth: 10, interval: 1 } }];
  await Store.write(data);
  await Payments.markActual(1, 'tx:10|date:2026-01-10|role:none', { actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false });
  let rows = resolved(await read()); assert.equal(rows.length, 3);
  assert.equal(rows[0].forecastAmount, 1000); assert.equal(rows[0].remainingCommitmentAmount, 600);
  assert.equal(rows[1].plannedAmount, 1000);
  await Payments.updateThisAndFuture(1, 'tx:10|date:2026-02-10|role:none', { amount: 1200 });
  rows = resolved(await read());
  assert.equal(rows[0].plannedAmount, 1000); assert.equal(rows[0].actualAmount, 400); assert.equal(rows[0].paymentComplete, false);
  assert.equal(rows[1].plannedAmount, 1200);
});

test('planned and paid line items remain separate; editing/removing paid lines updates the open balance', async () => {
  const data = seed(), plan = [{ id: 'planned-a', date: '2026-01-10', description: 'Part A', amount: 600 },
    { id: 'planned-b', date: '2026-01-10', description: 'Part B', amount: 400 }];
  data.scenarios[0].transactionOccurrences[0].lineItems = plan;
  await Store.write(data);
  await Payments.markActual(1, 'occurrence:1', { actualDate: '2026-01-12', paymentComplete: false,
    lineItems: [{ id: 'paid-a', amount: 100, date: '2026-01-11' }, { id: 'paid-b', amount: 300, date: '2026-01-12' }] });
  assert.deepEqual((await read()).transactionOccurrences[0].plannedLineItems.map(i => i.amount), [600, 400]);
  await Payments.updateActualOccurrence(1, 'occurrence:1', { lineItems: [{ id: 'paid-b', amount: 300, date: '2026-01-12' }] });
  const [o] = resolved(await read());
  assert.equal(o.plannedAmount, 1000); assert.equal(o.actualAmount, 300); assert.equal(outstandingPayment(o), 700);
  await Payments.restoreActualToPlanned(1, 'occurrence:1');
  const restored = (await read()).transactionOccurrences[0];
  assert.equal(restored.actualAmount, null); assert.equal(restored.paymentComplete, undefined);
  assert.deepEqual(restored.lineItems.map(i => i.amount), [600, 400]);
});

test('projections post paid and outstanding portions once, on their respective dates', async () => {
  await Store.write(seed());
  await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-02-05', paymentComplete: false });
  const rows = await generateProjectionsForScenario(await read(), { ...window, periodTypeId: 3 }, lookup);
  const main = rows.filter(row => Number(row.accountId) === 1);
  assert.equal(main[0].balance, 1400); assert.equal(main[1].balance, 1000); assert.equal(main[2].balance, 1000);
});

test('a split payment does not charge its capital or interest component twice', async () => {
  const data = seed(); data.scenarios[0].transactionOccurrences[0].interestAmount = 200;
  await Store.write(data);
  await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-02-05', paymentComplete: false });
  const rows = (await generateProjectionsForScenario(await read(), { ...window, periodTypeId: 3 }, lookup)).filter(row => row.accountId === 1);
  assert.equal(rows.reduce((sum, row) => sum + row.interestOut, 0), 200);
  assert.equal(rows.reduce((sum, row) => sum + row.capitalOut, 0), 800);
});

test('calculated envelopes include partial actuals and remaining detail commitments without double counting', async () => {
  const data = seed(), s = data.scenarios[0];
  s.accounts[2].behavior = 'virtual'; s.accounts[2].behaviorEffectiveDate = '2026-01-01';
  s.transactionOccurrences[0].primaryAccountId = 3;
  s.transactionOccurrences.push({ id: 2, occurrenceKey: 'occurrence:2', origin: 'manual', status: 'planned',
    primaryAccountId: 1, secondaryAccountId: 3, transactionTypeId: 2, scheduledDate: '2026-01-01', plannedAmount: 1000 });
  s.virtualBudgetAllocations = [{ id: 'envelope', virtualAccountId: 3, fundingAccountId: 1, mode: 'calculated', allowance: 0,
    startDate: '2026-01-01', endDate: '2026-01-31', fundingOccurrenceKey: 'occurrence:2', detailOccurrenceKeys: ['occurrence:1'], closed: false }];
  await Store.write(data);
  await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false });
  const [budget] = resolveScenarioVirtualBudgets({ scenario: await read(), startDate: '2026-01-01', endDate: '2026-01-31' }).budgets;
  assert.equal(budget.actualSpending, 400); assert.equal(budget.remainingCommitments, 600); assert.equal(budget.forecastAmount, 1000);
});

test('schema 48 actuals remain completed; partial metadata round-trips through cloud and invalid flags fail checking', async () => {
  const old = seed(); old.schemaVersion = 48;
  Object.assign(old.scenarios[0].transactionOccurrences[0], { status: 'actual', actualAmount: 400, actualDate: '2026-01-12' });
  const next = migrateAppData(old);
  assert.equal(outstandingPayment(resolved(next.scenarios[0])[0]), 0);
  await Store.write(seed());
  await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false });
  const saved = await Store.read(), encoded = await encodeCloudSnapshot(saved), decoded = await decodeCloudSnapshot(encoded, encoded.chunks);
  assert.equal(decoded.scenarios[0].transactionOccurrences[0].paymentComplete, false);
  const invalid = structuredClone(saved); invalid.scenarios[0].transactionOccurrences[0].paymentComplete = 'false';
  assert.equal(validateAppData(invalid).isValid, false);
  await assert.rejects(() => Payments.updateActualOccurrence(1, 'occurrence:1', { paymentComplete: 'false' }), /true or false/);
});

test('statement lines retain open state; add actual plus close appends the final payment instead of replacing prior payments', async () => {
  await Store.write(seed());
  await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false });
  const csv = [STATEMENT_HEADERS.join(','), ...[[1, '2026-01-15', -200, 1400], [2, '2026-01-20', -400, 1000]].map(([n, date, amount, balance]) =>
    [n, 'synthetic-bank', date, `${date} 12:00`, 'Synthetic bill', 'Synthetic bill', 'Expenses', 'Services', '', amount, '', balance].join(','))].join('\n');
  const id = await retainStatement(1, 'synthetic.csv', csv), period = { id: '2026-01', type: 'Month', startDate: '2026-01-01', endDate: '2026-01-31' };
  const common = { primaryAccountId: 1, secondaryAccountId: 2, occurrenceKey: 'occurrence:1', period, expectedAmount: 1000 };
  await Payments.applyStatementDecisions(1, id, [{ ...common, index: 0, action: 'line', expectedActualAmount: 400 }]);
  let [o] = resolved(await read()); assert.equal(o.actualAmount, 600); assert.equal(outstandingPayment(o), 400);
  assert.equal(statementAmountMatches({ amountCents: -40000 }, o, { amountMatchingEnabled: true }), true);
  await Payments.applyStatementDecisions(1, id, [{ ...common, index: 1, action: 'match', expectedActualAmount: 600 }]);
  [o] = resolved(await read()); assert.equal(o.actualAmount, 1000); assert.equal(o.paymentComplete, true); assert.equal(outstandingPayment(o), 0);
});

test('agent proposals can record partial actuals through the same manager without mutating their input', async () => {
  const data = seed(), original = structuredClone(data);
  const result = await runAgentEngine(data, { kind: 'prepare', operations: [{ operation: 'occurrence.actual',
    args: [1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false }] }] });
  assert.equal(result.applicable, true);
  assert.equal(result.data.scenarios[0].transactionOccurrences[0].paymentComplete, false);
  assert.deepEqual(data, original);
});

test('a what-if keeps actual partial history; duplicating it creates an independent plan, not an invalid open actual', async () => {
  await Store.write(seed());
  await Payments.markActual(1, 'occurrence:1', { actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false });
  const created = await Variants.create(1, { name: 'Synthetic what-if', periodType: 'Month', periodId: '2026-01',
    startDate: '2026-01-01', endDate: '2026-01-31', occurrences: resolved(await read()) });
  await Variants.duplicateOccurrence(1, created.variant.id, 'occurrence:1');
  const [source, copy] = (await read()).planning.periodVariants[0].occurrences;
  assert.equal(source.paymentComplete, false); assert.equal(copy.status, 'planned'); assert.equal(copy.paymentComplete, undefined);
  assert.equal(copy.plannedAmount, 1000); assert.equal(validateAppData(await Store.read()).isValid, true);
});
