const { test, expect } = require('@playwright/test');
const { gotoFTrack, loadSmokeData, currentScenario } = require('../helpers/app-data');
const { selectWorkflow, expectNoHorizontalOverflow } = require('../helpers/ui');
function seed() {
  const data = loadSmokeData(), s = data.scenarios[0];
  s.transactions = []; s.splitTransactionSets = []; s.virtualBudgetAllocations = [];
  s.transactionOccurrences = [{ id: 9001, occurrenceKey: 'occurrence:9001', origin: 'manual', status: 'planned',
    scheduledDate: '2026-01-10', plannedAmount: 1000, primaryAccountId: 1, secondaryAccountId: 2,
    transactionTypeId: 2, description: 'Partial payment test' }];
  return data;
}
const card = page => page.locator('#budgetSection .plan-actuals-item').filter({ hasText: 'Partial payment test' });
function field(editor, name) { return editor.locator('label.grid-summary-label').filter({ hasText: new RegExp(`^${name}$`) }).locator('..'); }
async function openEditor(page) {
  await card(page).locator('.plan-actuals-description').click();
  const editor = card(page).locator('form.plan-actuals-editor'); await expect(editor).toBeVisible(); return editor;
}
function metric(page, name) {
  return page.locator('#budgetSection .total-metric').filter({ has: page.locator('.label').filter({ hasText: new RegExp(`^${name}$`) }) }).locator('.value');
}

test('save an actual amount while keeping the payment open, then complete and reopen it without losing actuals', async ({ page }) => {
  await gotoFTrack(page, seed()); await selectWorkflow(page, 'General');
  await page.getByRole('tab', { name: 'Period', exact: true }).click();
  let editor = await openEditor(page);
  // No status change is required: entering paid money on a plan leaves it open.
  await field(editor, 'Actual amount').locator('input').fill('400');
  await expect(editor.getByRole('checkbox', { name: 'Payment complete', exact: true })).not.toBeChecked();
  await expect(editor).toContainText('600');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(card(page).locator('.plan-actuals-completion')).toContainText('Partial');
  await expect(metric(page, 'Actual Net')).toContainText('400');
  await expect(metric(page, 'Open Commitments')).toContainText('600');
  let saved = (await currentScenario(page)).transactionOccurrences[0];
  expect(saved).toMatchObject({ status: 'actual', actualAmount: 400, plannedAmount: 1000, paymentComplete: false });
  await page.locator('#plan-status-inline').selectOption('planned');
  await expect(card(page)).toBeVisible();
  await page.locator('#plan-status-inline').selectOption('actual');
  await expect(card(page)).toBeVisible();
  await page.locator('#plan-status-inline').selectOption('');
  await page.reload();
  editor = await openEditor(page);
  await editor.getByRole('checkbox', { name: 'Payment complete', exact: true }).check();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(card(page).locator('.plan-actuals-completion')).not.toContainText('Partial');
  await expect(metric(page, 'Open Commitments')).not.toContainText('600');
  saved = (await currentScenario(page)).transactionOccurrences[0];
  expect(saved.actualAmount).toBe(400); expect(saved.paymentComplete).toBe(true);
  editor = await openEditor(page);
  await editor.getByRole('checkbox', { name: 'Payment complete', exact: true }).uncheck();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(metric(page, 'Open Commitments')).toContainText('600');
  await selectWorkflow(page, 'Plan & Actuals (Detail)');
  await expect(page.locator('#budgetSection .tabulator-header')).toContainText('Still Open');
  await expect(page.locator('#budgetSection .tabulator-row').filter({ hasText: 'Partial payment test' })).toContainText('Partial');
});

test('partial-payment line items update only actuals and remaining balance, not the plan', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const data = seed(), o = data.scenarios[0].transactionOccurrences[0];
  Object.assign(o, { status: 'actual', actualAmount: 400, actualDate: '2026-01-10', paymentComplete: false });
  await gotoFTrack(page, data); await selectWorkflow(page, 'General');
  await page.getByRole('tab', { name: 'Period', exact: true }).click();
  let editor = await openEditor(page);
  await editor.getByRole('button', { name: '+ Add line item', exact: true }).click();
  await editor.locator('.plan-actuals-line-item-amount').last().fill('300');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(metric(page, 'Open Commitments')).toContainText('300');
  let saved = (await currentScenario(page)).transactionOccurrences[0];
  expect(saved.plannedAmount).toBe(1000); expect(saved.actualAmount).toBe(700); expect(saved.paymentComplete).toBe(false);
  editor = await openEditor(page);
  await editor.getByRole('button', { name: 'Remove line item', exact: true }).last().click();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(metric(page, 'Open Commitments')).toContainText('600');
  saved = (await currentScenario(page)).transactionOccurrences[0]; expect(saved.plannedAmount).toBe(1000); expect(saved.actualAmount).toBe(400);
  await expectNoHorizontalOverflow(page);
});

test('schema 48 browser data upgrades without reopening existing actuals', async ({ page }) => {
  const data = seed(); data.schemaVersion = 48;
  Object.assign(data.scenarios[0].transactionOccurrences[0], { status: 'actual', actualAmount: 400, actualDate: '2026-01-10' });
  await page.addInitScript(data => localStorage.setItem('ftrack:app-data', JSON.stringify(data)), data);
  await page.goto('/pages/ftrack.html');
  const review = page.locator('.data-upgrade-modal'); await expect(review).toContainText('48 → 50');
  await review.getByRole('button', { name: 'Apply Upgrade to Browser Data', exact: true }).click();
  await expect(page.locator('.data-upgrade-modal')).toHaveCount(0);
  await selectWorkflow(page, 'General'); await page.getByRole('tab', { name: 'Period', exact: true }).click();
  await expect(card(page).locator('.plan-actuals-completion')).not.toContainText('Partial');
  expect((await currentScenario(page)).transactionOccurrences[0].actualAmount).toBe(400);
});
