const { test, expect } = require('@playwright/test');
const { gotoFTrack, loadSmokeData, readAppData } = require('../helpers/app-data');
const { selectWorkflow } = require('../helpers/ui');
const path = require('node:path');

function seed() {
  const data = loadSmokeData(); const scenario = data.scenarios[0];
  scenario.timeframe = { startDate: '2026-11-01', endDate: '2026-11-30', periodTypeId: 3 };
  scenario.accounts = [1, 2, 3].map(id => ({ id, name: ['Main test', 'Running Costs test', 'Shop test'][id - 1],
    type: id === 3 ? 5 : 1, currency: 1, startingBalance: id === 1 ? 5000 : 0, openDate: '2026-01-01',
    behavior: id === 2 ? 'virtual' : 'standard', ...(id === 2 ? { behaviorEffectiveDate: '2026-11-01' } : {}) }));
  scenario.transactions = []; scenario.splitTransactionSets = [];
  scenario.transactionOccurrences = [
    { id: 1, occurrenceKey: 'occurrence:1', origin: 'manual', status: 'planned', primaryAccountId: 1,
      secondaryAccountId: 2, transactionTypeId: 2, scheduledDate: '2026-11-01', plannedAmount: 2000, description: 'Allocation test' },
    { id: 2, occurrenceKey: 'occurrence:2', origin: 'manual', status: 'actual', primaryAccountId: 2,
      secondaryAccountId: 3, transactionTypeId: 2, scheduledDate: '2026-11-05', plannedAmount: 500,
      actualAmount: 650, actualDate: '2026-11-05', description: 'Purchase test' }
  ];
  scenario.virtualBudgetAllocations = [{ id: 'running', virtualAccountId: 2, fundingAccountId: 1,
    fundingOccurrenceKey: 'occurrence:1', startDate: '2026-11-01', endDate: '2026-11-30', mode: 'fixed',
    allowance: 2000, baselineAmount: 2000, closed: false, detailOccurrenceKeys: ['occurrence:2'] }];
  scenario.projection = { config: scenario.timeframe, rows: [], stale: false };
  data.uiState.lastScenarioId = scenario.id;
  return data;
}

test.beforeEach(async ({ page }) => {
  await page.route('**/tabulator.min.js', route => route.fulfill({ path: path.resolve('node_modules/tabulator-tables/dist/js/tabulator.min.js'), contentType: 'text/javascript' }));
});

test('accounts and Plan & Actuals expose shared budget controls; edits stay open and closure is deliberate', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await gotoFTrack(page, seed());
  await selectWorkflow(page, 'Accounts (Detail)');
  await page.getByRole('button', { name: 'Virtual budgets', exact: true }).click();
  const modal = page.locator('.virtual-accounts-modal');
  await expect(modal).toBeVisible();
  await modal.getByLabel('Period allocation', { exact: true }).selectOption('running');
  await expect(modal).toContainText('Spent');
  await expect(modal.locator('.tabulator-row')).toHaveCount(1);
  await modal.getByLabel('Fixed allowance', { exact: true }).fill('2200');
  await modal.getByRole('button', { name: 'Save allocation', exact: true }).click();
  await expect.poll(async () => (await readAppData(page)).scenarios[0].virtualBudgetAllocations[0].allowance).toBe(2200);
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: 'Close period', exact: true }).click();
  await expect(modal.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible();
  await modal.getByRole('button', { name: 'Reopen', exact: true }).click();
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await selectWorkflow(page, 'General');
  await page.getByRole('tab', { name: 'Period', exact: true }).click();
  await expect(page.locator('#budgetSection').getByRole('button', { name: 'Virtual budgets', exact: true })).toBeVisible();
  await page.locator('#budgetSection').getByRole('button', { name: 'Virtual budgets', exact: true }).click();
  await expect(modal).toBeVisible();
  await modal.getByLabel('Period allocation', { exact: true }).selectOption('running');
  await page.screenshot({ path: '/tmp/ftrack-virtual-desktop.png' });
  expect(errors).toEqual([]);
});

test('Virtual manager remains usable on phones without page-width overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoFTrack(page, seed());
  await page.evaluate(async () => { const { openVirtualAccountsModal } = await import('/js/ui/components/modals/virtual-accounts-modal.js');
    const data = JSON.parse(localStorage.getItem('ftrack:app-data')); await openVirtualAccountsModal({ scenarioId: data.scenarios[0].id }); });
  const modal = page.locator('.virtual-accounts-modal');
  await modal.getByLabel('Period allocation', { exact: true }).selectOption('running');
  await expect(modal.getByRole('button', { name: 'Save allocation', exact: true })).toBeVisible();
  expect(await modal.evaluate(node => node.scrollWidth <= node.clientWidth + 2)).toBe(true);
  await page.screenshot({ path: '/tmp/ftrack-virtual-phone.png' });
});

test('data checker repairs Virtual links in a draft, reports changes, and applies only validated data', async ({ page }) => {
  await gotoFTrack(page, seed());
  await selectWorkflow(page, 'Accounts (Detail)');
  await page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem('ftrack:app-data'));
    data.scenarios[0].virtualBudgetAllocations[0].detailOccurrenceKeys = ['missing'];
    localStorage.setItem('ftrack:app-data', JSON.stringify(data));
  });
  await page.locator('#topbar-validate').click();
  await page.getByRole('button', { name: 'Current Browser Data' }).click();
  const review = page.locator('.data-upgrade-modal');
  await expect(review).toContainText('Failed');
  await review.getByRole('button', { name: 'Review Virtual Budget Links', exact: true }).click();
  await page.getByRole('button', { name: 'Review links', exact: true }).click();
  const modal = page.locator('.virtual-accounts-modal');
  await modal.getByLabel('Period allocation', { exact: true }).selectOption('running');
  await modal.getByRole('button', { name: 'Remove stale links', exact: true }).click();
  await modal.getByRole('button', { name: 'Include all displayed', exact: true }).click();
  await modal.getByRole('button', { name: 'Save allocation', exact: true }).click();
  await expect(review).toContainText('Passed');
  await expect(review).toContainText('detailOccurrenceKeys');
  // Draft review must not silently alter the browser cache.
  expect((await readAppData(page)).scenarios[0].virtualBudgetAllocations[0].detailOccurrenceKeys).toEqual(['missing']);
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await review.getByRole('button', { name: 'Apply Upgrade to Browser Data', exact: true }).click();
  await expect.poll(async () => (await readAppData(page)).scenarios[0].virtualBudgetAllocations[0].detailOccurrenceKeys).toEqual(['occurrence:2']);
});
