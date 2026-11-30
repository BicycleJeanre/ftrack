const { test, expect } = require('@playwright/test');
const { loadSmokeData, seedAppData, readAppData } = require('../helpers/app-data');

test('schema upgrade lets the user correct three invalid rule amounts before applying', async ({ page }) => {
  const data = loadSmokeData(); data.schemaVersion = 46;
  const scenario = data.scenarios[0];
  const template = structuredClone(scenario.transactions[0]);
  for (const id of [7001, 7002, 7003]) scenario.transactions.push({ ...template, id, amount: null,
    lineItems: [], description: `Synthetic invalid amount ${id}` });
  const originals = structuredClone(scenario.transactions);
  await seedAppData(page, data);
  await page.goto('/pages/ftrack.html');
  const review = page.locator('.data-upgrade-modal');
  await expect(review).toContainText('Found 3 validation issues');
  await expect(review.getByRole('button', { name: 'Apply Upgrade to Browser Data', exact: true })).toHaveCount(0);
  for (const id of [7001, 7002]) {
    await review.getByLabel(`Correction for rule ${id}`, { exact: true }).selectOption('set-amount');
    await review.getByLabel(`Planned amount for rule ${id}`, { exact: true }).fill('100');
  }
  await review.getByRole('button', { name: 'Preview amount corrections', exact: true }).click();
  await expect(review).toContainText('Found 1 validation issue');
  await expect(review).toContainText('transactions');
  expect((await readAppData(page)).schemaVersion).toBe(46);
  expect((await readAppData(page)).scenarios[0].transactions).toEqual(originals);
  await review.getByLabel('Correction for rule 7003', { exact: true }).selectOption('set-amount');
  await review.getByLabel('Planned amount for rule 7003', { exact: true }).fill('300');
  await review.getByRole('button', { name: 'Preview amount corrections', exact: true }).click();
  await expect(review).toContainText('Passed');
  await expect(review).toContainText('transactions');
  await review.getByRole('button', { name: 'Apply Upgrade to Browser Data', exact: true }).click();
  await expect.poll(async () => (await readAppData(page)).schemaVersion).toBe(48);
  const saved = await readAppData(page);
  expect(saved.scenarios[0].transactions.filter(row => row.id >= 7001).map(row => row.amount)).toEqual([100, 100, 300]);
  expect(saved.migrationReport.reviewedRuleCorrections).toHaveLength(3);
});

test('schema 46 zero-value rules upgrade unchanged without requiring repairs', async ({ page }) => {
  const data = loadSmokeData(); data.schemaVersion = 46;
  const scenario = data.scenarios[0]; const template = structuredClone(scenario.transactions[0]);
  for (const id of [7001, 7002, 7003]) scenario.transactions.push({ ...template, id, amount: 0, lineItems: [], description: `Synthetic zero rule ${id}` });
  await seedAppData(page, data); await page.goto('/pages/ftrack.html');
  const review = page.locator('.data-upgrade-modal');
  await expect(review).toContainText('Passed');
  await expect(review.locator('.data-upgrade-amount-review')).toHaveCount(0);
  await review.getByRole('button', { name: 'Apply Upgrade to Browser Data', exact: true }).click();
  await expect.poll(async () => (await readAppData(page)).schemaVersion).toBe(48);
  expect((await readAppData(page)).scenarios[0].transactions.filter(row => row.id >= 7001).map(row => row.amount)).toEqual([0, 0, 0]);
});
