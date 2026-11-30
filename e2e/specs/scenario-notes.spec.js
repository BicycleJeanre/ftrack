const { test, expect } = require('@playwright/test');
const { gotoFTrack, currentScenario, loadSmokeData } = require('../helpers/app-data');
const { selectWorkflow } = require('../helpers/ui');

test('scenario and linked field notes are editable, searchable and retained after refresh', async ({ page }) => {
  await gotoFTrack(page);
  await page.getByRole('button', { name: 'Scenario working notes', exact: true }).click();
  const modal = page.locator('.scenario-notes-modal');
  await modal.getByLabel('Working note', { exact: true }).fill('Remember to discuss insurance assumptions');
  await modal.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toContainText('Remember to discuss insurance assumptions');
  await modal.getByRole('button', { name: 'Edit', exact: true }).click();
  await modal.getByLabel('Working note', { exact: true }).fill('Insurance estimate needs review');
  await modal.getByRole('button', { name: 'Save note', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toContainText('Insurance estimate needs review');
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Scenario working notes', exact: true })).toHaveText('Notes (1)');
  const scenario = await currentScenario(page);
  // Exercise the same field-note launcher used in account/transaction editors.
  await page.evaluate(async id => {
    const { installFieldNotes } = await import('/js/ui/components/widgets/field-notes.js');
    const root = document.createElement('div'); root.id = 'notes-test-field';
    const label = document.createElement('label'); label.textContent = 'Description'; root.append(label); document.body.append(root);
    await installFieldNotes(root, { scenarioId: id.scenarioId, kind: 'account', id: id.accountId, fields: { Description: 'description' } });
  }, { scenarioId: scenario.id, accountId: scenario.accounts[0].id });
  await page.getByRole('button', { name: 'Notes for Description', exact: true }).click();
  await modal.getByLabel('Working note', { exact: true }).fill('<script>not executable</script>');
  await modal.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toHaveCount(1);
  await expect(modal.locator('.tabulator-row')).toContainText('<script>not executable</script>');
  await modal.getByRole('button', { name: 'Show all notes', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toHaveCount(2);
  await expect(modal.getByLabel('Working note', { exact: true })).toHaveValue('');
  await page.screenshot({ path: '/tmp/ftrack-scenario-notes-desktop.png' });
  expect((await currentScenario(page)).notes).toHaveLength(2);
});

test('notes modal remains usable on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoFTrack(page);
  await page.getByRole('button', { name: 'Scenario working notes', exact: true }).click();
  const modal = page.locator('.scenario-notes-modal');
  await modal.getByLabel('Working note', { exact: true }).fill('Phone note');
  await modal.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toContainText('Phone note');
  await page.screenshot({ path: '/tmp/ftrack-scenario-notes-phone.png' });
  const bounds = await modal.boundingBox();
  expect(bounds.width).toBeLessThanOrEqual(390);
});

test('real transaction editor and detail grid expose working notes without changing amounts', async ({ page }) => {
  await gotoFTrack(page);
  await selectWorkflow(page, 'General');
  await page.getByRole('tab', { name: 'Period', exact: true }).click();
  const before = await currentScenario(page);
  const card = page.locator('#budgetSection .plan-actuals-item', { hasText: 'Groceries budget' });
  await card.locator('.plan-actuals-description').click();
  const editor = card.locator('form.plan-actuals-editor');
  await editor.getByRole('button', { name: 'Notes for Current plan', exact: true }).click();
  const modal = page.locator('.scenario-notes-modal');
  await modal.getByLabel('Working note', { exact: true }).fill('Plan based on last month');
  await modal.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toHaveCount(1);
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Notes for Current plan', exact: true })).toHaveText('✎ 1');
  const after = await currentScenario(page);
  expect(after.transactionOccurrences).toEqual(before.transactionOccurrences);
  expect(after.transactions).toEqual(before.transactions);
  expect(after.notes[0].target.field).toBe('plannedAmount');
  await selectWorkflow(page, 'Accounts (Detail)');
  const cell = page.locator('#accountsSection .tabulator-row .tabulator-cell[tabulator-field="startingBalance"]').first();
  await cell.click({ button: 'right' });
  await page.getByText('Field notes…', { exact: true }).click();
  await expect(modal).toBeVisible();
  await expect(modal.getByLabel('Field (optional)', { exact: true })).toHaveValue('startingBalance');
});

test('Workshop setup field pencils save notes without overwriting unsaved assumptions', async ({ page }) => {
  const data = loadSmokeData();
  data.scenarios[0].planning = { workshopStrategy: 'business', businessModel: {
    cashAccountId: '1', variables: [{ id: 'clients', name: 'Clients', value: '5', overrides: '' }],
    flows: [{ id: 'test-flow', name: 'Subscription', kind: 'revenue', model: 'fixed', rate: '100', frequency: 'monthly' }]
  } };
  await gotoFTrack(page, data);
  await selectWorkflow(page, 'Workshop');
  const feature = page.locator('[data-business-model]');
  await feature.getByLabel('Default value', { exact: true }).fill('9');
  await feature.getByRole('button', { name: 'Notes for Default value', exact: true }).click();
  const modal = page.locator('.scenario-notes-modal');
  await modal.getByLabel('Working note', { exact: true }).fill('Conservative estimate');
  await modal.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toContainText('Conservative estimate');
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(feature.getByLabel('Default value', { exact: true })).toHaveValue('9');
  const saved = await currentScenario(page);
  expect(saved.planning.businessModel.variables[0].value).toBe('5');
  expect(saved.notes[0].target).toMatchObject({ kind: 'workshop-variable', id: 'clients', field: 'value' });
  await feature.getByRole('button', { name: 'Notes for Amount', exact: true }).click();
  await modal.getByLabel('Working note', { exact: true }).fill('Rate assumption');
  await modal.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(modal.locator('.tabulator-row')).toContainText('Rate assumption');
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await feature.getByRole('button', { name: 'Save setup', exact: true }).click();
  await expect.poll(async () => (await currentScenario(page)).planning.businessModel.flows[0].id).toBe('test-flow');
  await page.reload();
  await expect(feature.getByRole('button', { name: 'Notes for Default value', exact: true })).toHaveText('✎ 1');
  await expect(feature.getByRole('button', { name: 'Notes for Amount', exact: true })).toHaveText('✎ 1');
  await page.getByLabel('Scenario setup strategy').selectOption('balanced');
  await page.locator('#adv-goals-panel .grid-summary-card').first().locator('.grid-summary-card-summary').click();
  await expect(page.locator('#adv-goals-panel').getByRole('button', { name: 'Notes for Target', exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Setup notes', exact: true })).toBeVisible();
});
