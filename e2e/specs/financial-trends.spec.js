const { test, expect } = require('@playwright/test');
const { gotoFTrack, loadSmokeData } = require('../helpers/app-data');
const { selectWorkflow, expectNoHorizontalOverflow } = require('../helpers/ui');
function seed() {
  const data = loadSmokeData(), scenario = data.scenarios[0];
  scenario.transactions = []; scenario.splitTransactionSets = []; scenario.virtualBudgetAllocations = [];
  scenario.transactionOccurrences = [
    { id: 9101, occurrenceKey: 'occurrence:9101', origin: 'manual', status: 'actual', scheduledDate: '2026-01-10', plannedAmount: 1000, actualAmount: 400, actualDate: '2026-01-12', paymentComplete: false, primaryAccountId: 1, secondaryAccountId: 2, transactionTypeId: 2 },
    { id: 9102, occurrenceKey: 'occurrence:9102', origin: 'manual', status: 'skipped', scheduledDate: '2026-01-10', plannedAmount: 9000, primaryAccountId: 1, secondaryAccountId: 2, transactionTypeId: 2 }
  ]; return data;
}
test('Plan & Actuals chart selects planned, actual or both, preserves filters/reload and remains usable on phones', async ({ page }) => {
  await gotoFTrack(page, seed()); await selectWorkflow(page, 'General');
  await page.getByRole('tab', { name: 'Chart', exact: true }).click();
  const host = page.locator('#budgetSection .financial-trend-host');
  await expect(host.locator('polyline[data-series]')).toHaveCount(2);
  await expect(host.locator('circle[data-series="planned"][data-date="2026-01-10"]')).toHaveAttribute('data-value', '-1000');
  await expect(host.locator('circle[data-series="actual"][data-date="2026-01-12"]')).toHaveAttribute('data-value', '-400');
  await page.locator('#plan-status-inline').selectOption('actual');
  await expect(host.locator('polyline[data-series]')).toHaveCount(1);
  await expect(host.locator('polyline[data-series="actual"]')).toBeVisible();
  await page.locator('#plan-status-inline').selectOption('planned');
  await expect(host.locator('polyline[data-series="planned"]')).toBeVisible();
  await page.locator('#plan-status-inline').selectOption('');
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Chart', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(host.locator('polyline')).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 }); await expectNoHorizontalOverflow(page);
  await page.getByRole('tab', { name: 'Period', exact: true }).click();
  await expect(page.locator('#budgetSection .plan-actuals-item').first()).toBeVisible();
  await selectWorkflow(page, 'Plan & Actuals (Detail)');
  await page.getByRole('tab', { name: 'Chart', exact: true }).click();
  await expect(host.locator('svg')).toBeVisible();
});
test('projection line trends switch between balances and signed money in/out without removing table and bar views', async ({ page }) => {
  await gotoFTrack(page); await selectWorkflow(page, 'Projections (Detail)');
  await page.locator('#projectionsSection button[title="Refresh projections now"]').click();
  await page.locator('#projections-display-select-inline').selectOption('balance');
  await expect(page.locator('#projectionsGrid polyline[data-series="balance"]')).toBeVisible();
  await page.locator('#projections-display-select-inline').selectOption('flow-trend');
  await expect(page.locator('#projectionsGrid polyline[data-series]')).toHaveCount(2);
  await page.locator('#projections-trend-lines').selectOption('expenses');
  await expect(page.locator('#projectionsGrid polyline[data-series]')).toHaveCount(1);
  const values = await page.locator('#projectionsGrid circle[data-series="expenses"]').evaluateAll(nodes => nodes.map(n => Number(n.dataset.value)));
  expect(values.length).toBeGreaterThan(0); expect(values.every(value => value <= 0)).toBe(true);
  await page.locator('#projections-display-select-inline').selectOption('table');
  await expect(page.locator('#projectionsGrid.tabulator')).toBeVisible();
});
