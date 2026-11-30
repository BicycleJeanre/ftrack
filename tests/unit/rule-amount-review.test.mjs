import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultAppData, sanitizeAppDataForWrite } from '../../js/shared/app-data-utils.js';
import { analyzeAppDataUpgrade } from '../../js/app/services/data-upgrade-service.js';
import { reviewInvalidRuleAmounts } from '../../js/app/services/data-repair-service.js';
import { readFileSync } from 'node:fs';
import { resolveScenarioOccurrences } from '../../js/domain/queries/resolve-scenario-occurrences.js';
import { generateProjectionsForScenario } from '../../js/domain/calculations/projection-engine.js';
import { encodeCloudSnapshot, decodeCloudSnapshot } from '../../js/app/services/cloud-snapshot-codec.js';
import * as Store from '../../js/app/services/storage-service.js';
import { markActual } from '../../js/app/managers/occurrence-manager.js';

function seed() {
  const data = createDefaultAppData();
  data.scenarios = [{ id: 1, name: 'Synthetic amount repair', version: 1,
    accounts: [1, 2].map(id => ({ id, name: `Synthetic account ${id}`, type: id === 1 ? 1 : 5,
      currency: 1, startingBalance: 0, openDate: '2026-01-01' })),
    transactions: [10, 11, 12].map(id => ({ id, primaryAccountId: 1, secondaryAccountId: 2,
      transactionTypeId: 2, amount: null, effectiveDate: '2026-11-01', description: `Synthetic rule ${id}` })),
    transactionOccurrences: [], timeframe: { startDate: '2026-01-01', endDate: '2026-12-31', periodTypeId: 3 }
  }];
  return sanitizeAppDataForWrite(data);
}
const correction = (id, amount) => ({ scenarioId: 1, ruleId: id, action: 'set-amount', amount });

test('invalid amounts need explicit review; preview validates and reports every correction', () => {
  const original = seed(); const untouched = structuredClone(original);
  assert.equal(analyzeAppDataUpgrade(original).validation.totalIssues, 3);
  const reviewedData = reviewInvalidRuleAmounts(original, [correction(10, 100), correction(11, 200), correction(12, 300)]);
  const result = analyzeAppDataUpgrade(original, { reviewedData, sourceKind: 'browser' });
  assert.equal(result.canApply, true); assert.equal(result.validation.totalIssues, 0);
  assert.ok(result.changes.some(entry => entry.path === 'scenarios[0].transactions[0].amount'));
  assert.equal(result.data.migrationReport.reviewedRuleCorrections.length, 3);
  assert.equal(result.data.migrationReport.reviewedRuleCorrections[0].originalRule.amount, null);
  assert.deepEqual(original, untouched);
});

test('partial corrections remain validation-blocked and invalid or duplicate decisions are atomic', () => {
  const original = seed();
  const partial = reviewInvalidRuleAmounts(original, [correction(10, 100)]);
  assert.equal(analyzeAppDataUpgrade(original, { reviewedData: partial }).canApply, false);
  for (const amount of [null, -1, NaN, Infinity, '100']) {
    assert.throws(() => reviewInvalidRuleAmounts(original, [correction(10, amount)]), /nonnegative/);
  }
  assert.throws(() => reviewInvalidRuleAmounts(original, [correction(10, 100), correction(10, 200)]));
  assert.equal(original.scenarios[0].transactions[0].amount, null);
  assert.equal(reviewInvalidRuleAmounts(original, [correction(10, 0)]).scenarios[0].transactions[0].amount, 0);
});

test('unused deletion is explicit and audited; linked history, variants, budgets and lineage block deletion', () => {
  const original = seed();
  const remove = { scenarioId: 1, ruleId: 10, action: 'remove-unused' };
  const next = reviewInvalidRuleAmounts(original, [remove]);
  assert.equal(next.scenarios[0].transactions.length, 2);
  assert.equal(next.migrationReport.reviewedRuleCorrections[0].originalRule.id, 10);
  for (const mutate of [
    scenario => { scenario.transactionOccurrences.push({ sourceTransactionId: 10, actualAmount: 500 }); },
    scenario => { scenario.transactions[1].supersedesTransactionId = 10; },
    scenario => { scenario.virtualBudgetAllocations.push({ detailOccurrenceKeys: ['tx:10|date:2026-11-01|role:none'] }); },
    scenario => { scenario.planning.periodVariants = [{ occurrences: [{ occurrenceKey: 'tx:10|date:2026-11-01|role:none' }] }]; },
    scenario => { scenario.statementImports = [{ decisions: { 0: { createdTransactionId: 10 } } }]; }
  ]) {
    const input = seed(); mutate(input.scenarios[0]);
    assert.throws(() => reviewInvalidRuleAmounts(input, [remove]), /referenced/);
  }
});

test('zero rules upgrade, project without movement, record nonzero actuals, and sync unchanged', async () => {
  const original = seed(); original.schemaVersion = 46;
  original.scenarios[0].transactions.forEach(rule => { rule.amount = 0; });
  const result = analyzeAppDataUpgrade(original, { sourceKind: 'browser' });
  assert.equal(result.canApply, true); assert.equal(result.validation.totalIssues, 0);
  assert.deepEqual(result.data.scenarios[0].transactions.map(rule => rule.amount), [0, 0, 0]);
  assert.equal(result.data.migrationReport.reviewedRuleCorrections, undefined);
  const scenario = result.data.scenarios[0];
  const lookup = JSON.parse(readFileSync(new URL('../../assets/lookup-data.json', import.meta.url), 'utf8'));
  const timeline = resolveScenarioOccurrences({ scenario, startDate: '2026-11-01', endDate: '2026-11-30' });
  assert.equal(timeline.occurrences.length, 3);
  assert.ok(timeline.occurrences.every(row => row.plannedAmount === 0 && row.forecastAmount === 0));
  const projections = await generateProjectionsForScenario(scenario, {}, lookup);
  assert.ok(projections.every(row => row.balance === 0));
  const memory = new Map(); globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  await Store.write(result.data);
  await markActual(1, 'tx:10|date:2026-11-01|role:none', { actualAmount: 50, actualDate: '2026-11-01' });
  const saved = await Store.read();
  assert.equal(saved.scenarios[0].transactions[0].amount, 0);
  assert.equal(saved.scenarios[0].transactionOccurrences[0].actualAmount, 50);
  const encoded = await encodeCloudSnapshot(saved);
  const decoded = await decodeCloudSnapshot(encoded, encoded.chunks);
  assert.equal(decoded.scenarios[0].transactions[0].amount, 0);
  assert.equal(decoded.scenarios[0].transactionOccurrences[0].actualAmount, 50);
});

test('missing, malformed, nonfinite and negative rule amounts are not converted into valid zeros', () => {
  for (const value of [null, undefined, '', 'not-an-amount', false, NaN, Infinity, -1]) {
    const input = seed(); input.scenarios[0].transactions.forEach(rule => { rule.amount = 0; });
    input.scenarios[0].transactions[0].amount = value;
    assert.equal(analyzeAppDataUpgrade(input).isValid, false, String(value));
  }
  const valid = seed(); valid.scenarios[0].transactions.forEach(rule => { rule.amount = '0'; });
  assert.equal(analyzeAppDataUpgrade(valid).isValid, true);
});
