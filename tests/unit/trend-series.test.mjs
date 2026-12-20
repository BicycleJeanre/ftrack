import test from 'node:test';
import assert from 'node:assert/strict';
import { planActualTrendPoints, projectionTrendPoints } from '../../js/shared/trend-series.js';
test('plan/actual trends keep planned and paid dates separate, including partial line items and zero-activity days', () => {
  const occurrences = [
    { status: 'actual', transactionTypeId: 2, plannedAmount: 1000, scheduledDate: '2026-01-01', actualAmount: 400, actualDate: '2026-01-04', paymentComplete: false,
      lineItems: [{ date: '2026-01-02', amount: 100 }, { date: '2026-01-04', amount: 300 }] },
    { status: 'actual', transactionTypeId: 1, plannedAmount: 0, scheduledDate: '2026-01-02', actualAmount: 25, actualDate: '2026-01-02' },
    { status: 'skipped', transactionTypeId: 2, plannedAmount: 900, scheduledDate: '2026-01-01' },
    { status: 'planned', excludeFromUnscopedTotals: true, transactionTypeId: 2, plannedAmount: 999, scheduledDate: '2026-01-01' }
  ];
  const before = JSON.stringify(occurrences);
  assert.deepEqual(planActualTrendPoints(occurrences, { startDate: '2026-01-01', endDate: '2026-01-04' }), [
    { date: '2026-01-01', planned: -1000, actual: 0 },
    { date: '2026-01-02', planned: 0, actual: -75 },
    { date: '2026-01-03', planned: 0, actual: 0 },
    { date: '2026-01-04', planned: 0, actual: -300 }
  ]);
  assert.equal(JSON.stringify(occurrences), before);
});
test('projection trends aggregate same-date accounts once with signed money out, sorted chronologically', () => {
  assert.deepEqual(projectionTrendPoints([
    { date: '2026-02-28', balance: 50, income: 20, expenses: 10 },
    { date: '2026-01-31', balance: 200, income: 100, expenses: -50 },
    { date: '2026-02-28', balance: -10, income: 0, expenses: -5 }
  ]), [
    { date: '2026-01-31', balance: 200, income: 100, expenses: -50 },
    { date: '2026-02-28', balance: 40, income: 20, expenses: -15 }
  ]);
  assert.deepEqual(planActualTrendPoints([]), []);
});
