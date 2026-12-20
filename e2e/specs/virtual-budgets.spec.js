const { test, expect } = require('@playwright/test');
const { gotoFTrack, loadSmokeData, readAppData } = require('../helpers/app-data');
const { selectWorkflow, confirmDialog } = require('../helpers/ui');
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

async function accountFields(page, name) {
  await selectWorkflow(page, 'Accounts (Detail)');
  const cell = page.locator('#accountsGrid .tabulator-cell[tabulator-field="name"]').filter({ hasText: name });
  const row = cell.locator('..');
  await row.locator('.tabulator-cell[tabulator-field="_detailsToggle"]').click();
  const editor = row.locator('.account-virtual-settings'); await expect(editor).toBeVisible(); return editor;
}

test('account editors contain budget settings and transaction shortcuts open the account', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await gotoFTrack(page, seed());
  const modal = await accountFields(page, 'Running Costs test');
  await expect(page.getByRole('button', { name: 'Virtual budgets', exact: true })).toHaveCount(0);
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
  await selectWorkflow(page, 'General');
  await page.getByRole('tab', { name: 'Period', exact: true }).click();
  const card = page.locator('#budgetSection .plan-actuals-item').filter({ hasText: 'Allocation test' });
  await card.locator('.plan-actuals-description').click();
  await card.getByRole('button', { name: 'Edit budget account', exact: true }).click();
  await expect(page.locator('#accountsSection .account-virtual-settings')).toBeVisible();
  await expect(page.locator('.virtual-accounts-modal')).toHaveCount(0);
  await page.screenshot({ path: '/tmp/ftrack-virtual-desktop.png' });
  expect(errors).toEqual([]);
});

test('inline Virtual fields remain usable on phones without page-width overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoFTrack(page, seed());
  await selectWorkflow(page, 'General');
  const card = page.locator('.account-card[data-account-id="2"]'); await card.locator('.account-card-name').click();
  const modal = card.locator('.account-virtual-settings');
  await modal.getByLabel('Period allocation', { exact: true }).selectOption('running');
  await expect(modal.getByRole('button', { name: 'Save allocation', exact: true })).toBeVisible();
  expect(await modal.evaluate(node => node.scrollWidth <= node.clientWidth + 2)).toBe(true);
  await page.screenshot({ path: '/tmp/ftrack-virtual-phone.png' });
  await modal.screenshot({ path: '/tmp/ftrack-virtual-phone-fields.png' });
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

test('existing summary account editor converts behavior with review and keeps other draft fields', async ({ page }) => {
  const data = seed();
  data.scenarios[0].accounts[1].behavior = 'standard';
  delete data.scenarios[0].accounts[1].behaviorEffectiveDate;
  data.scenarios[0].virtualBudgetAllocations = [];
  await gotoFTrack(page, data); await selectWorkflow(page, 'General');
  const original = (await readAppData(page)).scenarios[0].transactionOccurrences;
  const card = page.locator('.account-card[data-account-id="2"]');
  await card.locator('.account-card-name').click();
  const editor = card.locator('.account-virtual-settings');
  await expect(editor.getByLabel('Account behavior', { exact: true })).toHaveValue('standard');
  await editor.getByLabel('Account behavior', { exact: true }).selectOption('virtual');
  await editor.getByLabel('Virtual from', { exact: true }).fill('2026-11-01');
  await editor.getByRole('button', { name: 'Save account behavior', exact: true }).click();
  // Cancel must not convert or edit history.
  await page.locator('.confirm-dialog button[title="Cancel"]').click();
  expect((await readAppData(page)).scenarios[0].accounts[1].behavior).toBe('standard');
  await editor.getByRole('button', { name: 'Save account behavior', exact: true }).click();
  await confirmDialog(page);
  await expect(editor.getByLabel('Allowance mode', { exact: true })).toBeVisible();
  expect((await readAppData(page)).scenarios[0].transactionOccurrences).toEqual(original);
  await editor.getByLabel('Period allocation', { exact: true }).selectOption('');
  await editor.getByRole('button', { name: 'Funding parent', exact: true }).click();
  await page.locator('.selection-dialog').getByRole('option', { name: /^Main test/ }).click();
  await editor.getByLabel('Funding transaction', { exact: true }).selectOption('occurrence:1');
  await editor.getByLabel('Allowance mode', { exact: true }).selectOption('calculated');
  const nameField = card.locator('label.accounts-detail-label').filter({ hasText: /^Name$/ }).locator('..').locator('input');
  await nameField.fill('Unsaved envelope name');
  await expect(editor.getByLabel('Fixed allowance', { exact: true })).toBeDisabled();
  await editor.getByRole('button', { name: 'Include all displayed', exact: true }).click();
  await expect(editor.getByLabel('Funding transaction', { exact: true })).toHaveValue('occurrence:1');
  await editor.getByRole('button', { name: 'Save allocation', exact: true }).click();
  await expect.poll(async () => (await readAppData(page)).scenarios[0].virtualBudgetAllocations[0]?.mode).toBe('calculated');
  await expect(editor).toBeVisible();
  await expect(nameField).toHaveValue('Unsaved envelope name');
  await page.reload();
  await page.locator('.account-card[data-account-id="2"] .account-card-name').click();
  await expect(page.locator('.account-card[data-account-id="2"]').getByLabel('Allowance mode', { exact: true })).toHaveValue('calculated');
});

test('quick-add account form includes Standard or Virtual behavior', async ({ page }) => {
  await gotoFTrack(page, seed()); await selectWorkflow(page, 'Workshop');
  await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('business');
  await page.getByRole('button', { name: 'Business cash account', exact: true }).click();
  await page.locator('.selection-dialog').getByRole('option', { name: /Add new account/ }).click();
  const modal = page.locator('.modal-quick-account');
  await modal.getByLabel('Name', { exact: true }).fill('New envelope test');
  await modal.getByLabel('Account behavior', { exact: true }).selectOption('virtual');
  await modal.getByLabel('Virtual from', { exact: true }).fill('2026-11-01');
  await modal.getByRole('button', { name: 'Use Account', exact: true }).click();
  await expect.poll(async () => (await readAppData(page)).scenarios[0].accounts.find(a => a.name === 'New envelope test')?.behavior).toBe('virtual');
});
