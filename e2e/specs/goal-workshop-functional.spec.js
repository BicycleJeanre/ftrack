const { test, expect } = require('@playwright/test');
const {
  gotoFTrack,
  currentScenario,
  waitForCollectionCount,
  waitForScenario
} = require('../helpers/app-data');
const { selectWorkflow } = require('../helpers/ui');

test.describe('Goal Workshop browser functionality', () => {
  test.beforeEach(async ({ page }) => {
    await gotoFTrack(page);
    await selectWorkflow(page, 'Workshop');
  });

  test('solves and applies an advanced goal plan as plan rules', async ({ page }) => {
    const before = (await currentScenario(page)).transactions.length;

    await page.locator('#generatePlanSection button[title="Solve — calculate suggested plan rules"]').click();
    await expect(page.locator('#adv-goal-solution-totals')).toContainText('Suggested Plan Rules');
    await expect(page.locator('#adv-goal-solution-totals')).toContainText('1');
    await expect(page.locator('#adv-goal-solution')).toContainText('Advanced Goal: Reach Savings Goal');

    const applyButton = page.locator('#generatePlanSection button[title="Apply — add plan rules to this scenario"]');
    await expect(applyButton).toBeEnabled();
    await applyButton.click();

    await waitForCollectionCount(page, 'transactions', before + 1);
    await waitForScenario(page, (scenario) =>
      scenario.transactions.some((transaction) =>
        transaction.description === 'Advanced Goal: Reach Savings Goal' &&
        Array.isArray(transaction.tags) &&
        transaction.tags.includes('adv-goal-generated')
      ), 'advanced goal plan rule applied');
  });

  test('combines business flows, compares variables through projections, and saves only the setup', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const before = await currentScenario(page);
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('business');
    const feature = page.locator('[data-business-model]');
    await expect(feature).toBeVisible();
    await feature.getByLabel('Minimum business closing cash (optional)', { exact: true }).fill('999999');
    await feature.getByRole('button', { name: 'Business cash account', exact: true }).click();
    await page.locator('.selection-dialog').getByRole('option', { name: /^Checking\b/ }).click();
    await feature.getByRole('button', { name: 'Add variable', exact: true }).click();
    await feature.getByLabel('Variable name', { exact: true }).fill('Subscribers');
    await feature.getByLabel('Default value', { exact: true }).fill('5');
    await feature.getByLabel('Revenue model preset', { exact: true }).selectOption({ label: 'Recurring customers' });
    await feature.getByRole('button', { name: 'Add preset', exact: true }).click();
    const revenue = feature.getByRole('group', { name: 'Flow 1', exact: true });
    await revenue.getByLabel('Flow name', { exact: true }).fill('Recurring fees');
    await expect(revenue.getByLabel('Calculation', { exact: true })).toHaveValue('volume');
    await revenue.getByLabel('Quantity variable', { exact: true }).selectOption({ label: 'Subscribers' });
    await revenue.getByLabel('Rate per unit', { exact: true }).fill('100');
    await feature.getByRole('button', { name: 'Add cost', exact: true }).click();
    const cost = feature.getByRole('group', { name: 'Flow 2', exact: true });
    await cost.getByLabel('Flow name', { exact: true }).fill('Payroll');
    await cost.getByLabel('Amount', { exact: true }).fill('300');
    await feature.getByLabel('Variable to test', { exact: true }).selectOption({ label: 'Subscribers' });
    await feature.getByLabel('Test from', { exact: true }).fill('2');
    await feature.getByLabel('Test to', { exact: true }).fill('6');
    await feature.getByLabel('Test step', { exact: true }).fill('2');
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByRole('status')).toContainText('Preview only');
    const comparison = feature.getByRole('table', { name: 'Compare test values' });
    await expect(comparison.getByRole('row')).toHaveCount(4);
    await expect(feature.getByText(/2 of 3 combinations meet break-even/)).toBeVisible();
    // Locator clicks can scroll overflow:hidden containers programmatically.
    // Exercise the actual wheel gesture a user relies on to reach the results.
    const contentArea = page.locator('.content-area');
    const runButton = feature.getByRole('button', { name: 'Test range', exact: true });
    await runButton.hover();
    const beforeWheel = await contentArea.evaluate(element => element.scrollTop);
    await page.mouse.wheel(0, 600);
    await expect.poll(() => contentArea.evaluate(element => element.scrollTop)).toBeGreaterThan(beforeWheel);
    await comparison.getByRole('button', { name: 'Preview Subscribers: 6', exact: true }).click();
    await expect(feature.getByRole('heading', { name: 'Preview · Subscribers: 6' })).toBeVisible();
    await feature.getByText('Review proposed Plan Rules (2)', { exact: true }).click();
    await expect(feature.getByRole('table', { name: 'Proposed account movements' })).toContainText('Recurring fees');
    await expect(feature.getByRole('table', { name: 'Proposed account movements' })).toContainText('Payroll');
    await feature.getByRole('button', { name: 'Save setup' }).click();
    await waitForScenario(page, current => current.planning.businessModel?.flows.length === 2);
    const after = await currentScenario(page);
    for (const key of ['transactions', 'transactionOccurrences', 'accounts', 'projection']) {
      expect(after[key]).toEqual(before[key]);
    }
    await page.reload();
    await expect(page.getByLabel('Scenario setup strategy', { exact: true })).toHaveValue('business');
    await expect(feature.getByLabel('Default value', { exact: true })).toHaveValue('5');
    await expect(feature.getByLabel('Flow name', { exact: true }).last()).toHaveValue('Payroll');
    await feature.getByLabel('Objective', { exact: true }).selectOption('maximize');
    await feature.getByLabel('Pause range', { exact: true }).check();
    await expect(feature.getByLabel('Test from', { exact: true })).toBeDisabled();
    await expect(feature.getByLabel('Objective', { exact: true })).toBeDisabled();
    await runButton.click();
    await expect(comparison.getByRole('columnheader', { name: 'Subscribers (default)', exact: true })).toBeVisible();
    await expect(comparison.getByRole('row')).toHaveCount(2);
    await expect(feature.getByRole('heading', { name: 'Best tested combination' })).toHaveCount(0);
    await comparison.getByRole('button', { name: 'Preview Subscribers: 5', exact: true }).click();
    await expect(feature.getByRole('heading', { name: 'Preview · Subscribers: 5' })).toBeVisible();
    await feature.getByRole('button', { name: 'Save setup' }).click();
    await waitForScenario(page, current => current.planning.businessModel?.testRanges[0]?.paused === true);
    await page.reload();
    await expect(feature.getByLabel('Pause range', { exact: true })).toBeChecked();
    await feature.getByLabel('Pause range', { exact: true }).uncheck();
    await expect(feature.getByLabel('Test from', { exact: true })).toHaveValue('2');
    await expect(feature.getByLabel('Test to', { exact: true })).toHaveValue('6');
    await expect(feature.getByLabel('Objective', { exact: true })).toHaveValue('maximize');
    await runButton.click();
    await expect(comparison.getByRole('row')).toHaveCount(4);
    await expect(feature.getByRole('heading', { name: 'Best tested combination' })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await feature.getByRole('button', { name: 'Preview projections', exact: true }).click();
    await expect(feature.getByRole('status')).toContainText('Preview only');
    await expect.poll(() => feature.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('balanced');
    await expect(page.locator('#adv-goals-panel')).toBeVisible();
  });

  test('adds and removes advanced goals and constraints', async ({ page }) => {
    const before = await currentScenario(page);
    const beforeGoals = before.advancedGoalSettings.goals.length;
    const beforeLocked = before.advancedGoalSettings.constraints.lockedAccountIds.length;

    await page.locator('#adv-goals-panel button[title="Add Goal"]').click();
    await waitForScenario(page, (scenario) => scenario.advancedGoalSettings.goals.length === beforeGoals + 1, 'goal added');

    await page.locator('#adv-goals-panel .grid-summary-card').last().locator('.grid-summary-card-summary').click();
    await page.locator('#adv-goals-panel .grid-summary-card').last().locator('button[title="Remove"]').click();
    await waitForScenario(page, (scenario) => scenario.advancedGoalSettings.goals.length === beforeGoals, 'goal removed');

    await page.locator('#adv-constraints-panel button[title="Add Constraint (start with Funding Account)"]').click();
    await expect(page.locator('#adv-constraints-panel .grid-summary-card')).toHaveCount(beforeLocked + 2);
    const newConstraint = page.locator('#adv-constraints-panel .grid-summary-card').last();
    await newConstraint.locator('.grid-summary-card-summary').click();
    await newConstraint.locator('select').first().selectOption('lockedAccount');
    await newConstraint.locator('select').nth(1).selectOption('3');
    await waitForScenario(page, (scenario) =>
      scenario.advancedGoalSettings.constraints.lockedAccountIds.length === beforeLocked + 1,
      'constraint added');

    await newConstraint.locator('button[title="Remove"]').click();
    await waitForScenario(page, (scenario) =>
      scenario.advancedGoalSettings.constraints.lockedAccountIds.length === beforeLocked,
      'constraint removed');
  });

  test('keeps variable overrides and flow timing collapsed and follows the scenario timeframe by default', async ({ page }) => {
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('business');
    const feature = page.locator('[data-business-model]');
    const scenario = await currentScenario(page);
    await feature.getByRole('button', { name: 'Add variable', exact: true }).click();
    const overrides = feature.getByLabel('Monthly overrides (optional)', { exact: true });
    await expect(overrides).toBeHidden();
    await feature.getByRole('button', { name: 'Monthly overrides', exact: true }).click();
    await overrides.fill('2026-02=8');
    await feature.getByRole('button', { name: 'Monthly overrides · Set', exact: true }).click();
    await expect(overrides).toBeHidden();

    await feature.getByRole('button', { name: 'Add cost', exact: true }).click();
    const flow = feature.getByRole('group', { name: 'Flow 1', exact: true });
    const start = flow.getByLabel('First activity date', { exact: true });
    const end = flow.getByLabel('Last activity date', { exact: true });
    const delay = flow.getByLabel('Payment delay (whole months)', { exact: true });
    await expect(start).toBeHidden();
    await expect(end).toBeHidden();
    await expect(delay).toBeHidden();
    await flow.getByRole('button', { name: 'Timing · Scenario timeframe' }).click();
    await expect(start).toHaveValue(scenario.timeframe.startDate);
    await expect(end).toHaveValue(scenario.timeframe.endDate);
    await expect(delay).toHaveValue('0');
    await start.fill('2026-02-01');
    await end.fill('2026-10-31');
    await delay.fill('2');
    await flow.getByRole('button', { name: 'Timing · Custom' }).click();
    await feature.getByRole('button', { name: 'Save setup' }).click();
    await waitForScenario(page, current => current.planning.businessModel?.flows[0]?.delay === '2');
    await page.reload();
    await expect(start).toBeHidden();
    await feature.getByRole('button', { name: 'Monthly overrides · Set' }).click();
    await expect(overrides).toHaveValue('2026-02=8');
    await flow.getByRole('button', { name: 'Timing · Custom' }).click();
    await expect(start).toHaveValue('2026-02-01');
    await expect(end).toHaveValue('2026-10-31');
    await expect(delay).toHaveValue('2');
    await flow.getByRole('button', { name: 'Use scenario defaults' }).click();
    await expect(start).toHaveValue(scenario.timeframe.startDate);
    await expect(end).toHaveValue(scenario.timeframe.endDate);
    await expect(delay).toHaveValue('0');
    await feature.getByRole('button', { name: 'Save setup' }).click();
    await waitForScenario(page, current => current.planning.businessModel?.flows[0]?.delay === '' &&
      current.planning.businessModel.flows[0].startDate === '' && current.planning.businessModel.flows[0].endDate === '');
  });

  test('tests, filters and previews variable combinations across an operating break-even window', async ({ page }) => {
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('business');
    const feature = page.locator('[data-business-model]');
    await feature.getByRole('button', { name: 'Business cash account', exact: true }).click();
    await page.locator('.selection-dialog').getByRole('option', { name: /Add new account/ }).click();
    const accountModal = page.locator('.modal-quick-account');
    await accountModal.getByLabel('Name', { exact: true }).fill('Break-even test cash');
    await accountModal.getByRole('button', { name: 'Use Account', exact: true }).click();
    await expect(feature.getByRole('button', { name: 'Business cash account', exact: true })).toContainText('Break-even test cash');
    await feature.getByLabel('Minimum business closing cash (optional)', { exact: true }).fill('0');
    await feature.getByRole('button', { name: 'Owner cash account (optional)', exact: true }).click();
    await page.locator('.selection-dialog').getByRole('option', { name: /^Checking\b/ }).click();

    for (const [index, name, value] of [[0, 'Customers', '2'], [1, 'Monthly fee', '50']]) {
      await feature.getByRole('button', { name: 'Add variable', exact: true }).click();
      await feature.getByLabel('Variable name', { exact: true }).nth(index).fill(name);
      await feature.getByLabel('Default value', { exact: true }).nth(index).fill(value);
    }
    await feature.getByRole('button', { name: 'Add revenue', exact: true }).click();
    const revenue = feature.getByRole('group', { name: 'Flow 1', exact: true });
    await revenue.getByLabel('Flow name', { exact: true }).fill('Customer fees');
    await revenue.getByLabel('Calculation', { exact: true }).selectOption('volume');
    await revenue.getByLabel('Quantity variable', { exact: true }).selectOption({ label: 'Customers' });
    await revenue.getByLabel('Rate or amount variable', { exact: true }).selectOption({ label: 'Monthly fee' });
    await feature.getByRole('button', { name: 'Add cost', exact: true }).click();
    const cost = feature.getByRole('group', { name: 'Flow 2', exact: true });
    await cost.getByLabel('Flow name', { exact: true }).fill('Fixed expense');
    await cost.getByLabel('Amount', { exact: true }).fill('150');

    await feature.getByRole('button', { name: 'Add test variable' }).click();
    for (const [index, label, start, end, step] of [[1, 'Customers', '2', '3', '1'], [2, 'Monthly fee', '50', '100', '50']]) {
      const range = feature.getByRole('group', { name: `Test range ${index}`, exact: true });
      await range.getByLabel('Variable to test', { exact: true }).selectOption({ label });
      await range.getByLabel('Test from', { exact: true }).fill(start);
      await range.getByLabel('Test to', { exact: true }).fill(end);
      await range.getByLabel('Test step', { exact: true }).fill(step);
    }
    await feature.getByLabel('Break-even check', { exact: true }).selectOption('ending');
    await feature.getByLabel('Break-even balance', { exact: true }).fill('0');
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByText(/3 of 4 combinations meet break-even/)).toBeVisible();
    const comparison = feature.getByRole('table', { name: 'Compare test values' });
    await expect(comparison.getByRole('columnheader').first()).toHaveText('Customers');
    await expect(comparison.getByRole('columnheader').nth(1)).toHaveText('Monthly fee');
    await expect(comparison.getByRole('columnheader').nth(2)).toHaveText('Operating revenue');
    await expect(comparison.getByRole('columnheader').nth(3)).toHaveText('Other revenue');
    await expect(comparison.getByRole('columnheader').nth(4)).toHaveText('Operating expenses');
    await expect(comparison.getByRole('columnheader').nth(5)).toHaveText('Other expenses');
    await expect(comparison.getByRole('row').nth(1).getByRole('cell').nth(5)).toContainText('150');
    await expect(comparison.getByRole('row').nth(1)).toContainText('Short by');
    await expect(comparison.getByRole('row').nth(3)).toContainText('Meets');
    await comparison.getByRole('button', { name: 'Preview Customers: 3 · Monthly fee: 50', exact: true }).click();
    await expect(feature.getByRole('heading', { name: 'Preview · Customers: 3 · Monthly fee: 50' })).toBeVisible();
    await feature.getByRole('button', { name: 'Save setup' }).click();
    await waitForScenario(page, scenario => scenario.planning.businessModel?.testRanges.length === 2 &&
      scenario.planning.businessModel.breakEven.threshold === '0');
    await page.reload();
    await expect(feature.getByLabel('Break-even check', { exact: true })).toHaveValue('ending');
    await expect(feature.getByRole('group', { name: 'Test range 2', exact: true })).toBeVisible();

    const firstRange = feature.getByRole('group', { name: 'Test range 1', exact: true });
    await firstRange.getByLabel('Test to', { exact: true }).fill('31');
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByText(/59 of 60 combinations meet break-even/)).toBeVisible();
    await expect(comparison.getByRole('row')).toHaveCount(51);
    await feature.getByRole('button', { name: 'Next results', exact: true }).click();
    await expect(comparison.getByRole('row')).toHaveCount(11);
    await comparison.getByRole('row').last().getByRole('cell').nth(1).click();
    await expect(feature.getByRole('heading', { name: 'Preview · Customers: 31 · Monthly fee: 100' })).toBeVisible();
    await expect(feature.getByRole('table', { name: 'Monthly cash flow and projected closing balances' }).getByRole('row')).toHaveCount(13);
    await expect(comparison.getByRole('columnheader', { name: 'Ending business cash', exact: true })).toHaveCount(0);

    await feature.getByLabel('Meets break-even only', { exact: true }).check();
    await expect(feature.getByText('Showing 1–50 of 59 combinations.')).toBeVisible();
    await expect(comparison).not.toContainText('Short by');
    await feature.getByLabel('Sort results', { exact: true }).selectOption({ label: 'Break-even result: high to low' });
    const firstResult = comparison.getByRole('row').nth(1);
    await expect(firstResult.getByRole('cell').nth(0)).toHaveText('31');
    await expect(firstResult.getByRole('cell').nth(1)).toHaveText('100');
    const sortControls = feature.getByLabel('Sort results', { exact: true });
    const columnNames = await comparison.getByRole('columnheader').getByRole('button').allTextContents();
    for (const column of columnNames) {
      await expect(sortControls.locator('option', { hasText: `${column}: low to high` })).toHaveCount(1);
      await expect(sortControls.locator('option', { hasText: `${column}: high to low` })).toHaveCount(1);
    }
    for (const name of ['Break-even result']) {
      const column = comparison.getByRole('columnheader', { name, exact: true });
      await column.getByRole('button', { name, exact: true }).click();
      await expect(column).toHaveAttribute('aria-sort', 'ascending');
      await expect(firstResult.getByRole('cell').nth(0)).toHaveText('3');
      await expect(firstResult.getByRole('cell').nth(1)).toHaveText('50');
      await column.getByRole('button', { name, exact: true }).click();
      await expect(column).toHaveAttribute('aria-sort', 'descending');
      await expect(firstResult.getByRole('cell').nth(0)).toHaveText('31');
      await expect(firstResult.getByRole('cell').nth(1)).toHaveText('100');
    }
    await feature.getByLabel('Sort results', { exact: true }).selectOption({ label: 'Monthly fee: low to high' });
    await expect(firstResult.getByRole('cell').nth(0)).toHaveText('3');
    await expect(firstResult.getByRole('cell').nth(1)).toHaveText('50');
    await feature.getByRole('button', { name: 'Next results', exact: true }).click();
    await expect(comparison.getByRole('row')).toHaveCount(10);
    await expect(feature.getByText('Showing 51–59 of 59 combinations.')).toBeVisible();

    const customerFilter = comparison.getByRole('columnheader', { name: 'Customers', exact: true })
      .getByLabel('Filter Customers', { exact: true });
    await customerFilter.fill('30; 31');
    await feature.getByLabel('Filter Monthly fee', { exact: true }).fill('100');
    await feature.getByLabel('Filter Break-even result', { exact: true }).selectOption('met');
    await feature.getByRole('button', { name: 'Apply column filters' }).click();
    await expect(feature.getByText('Showing 1–2 of 2 combinations.')).toBeVisible();
    await expect(firstResult.getByRole('cell').nth(0)).toHaveText('30');
    await expect(comparison.getByRole('row').last().getByRole('cell').first()).toHaveText('31');
    await customerFilter.fill('31');
    await feature.getByRole('button', { name: 'Apply column filters' }).click();
    await expect(feature.getByText('Showing 1–1 of 1 combinations.')).toBeVisible();
    await expect(firstResult.getByRole('cell').nth(0)).toHaveText('31');
    await feature.getByLabel('Filter Monthly fee', { exact: true }).fill('999');
    await feature.getByRole('button', { name: 'Apply column filters' }).click();
    await expect(feature.getByText('No combinations match the selected filters.')).toBeVisible();
    await expect(customerFilter).toHaveValue('31');
    await expect(comparison.locator('tbody tr')).toHaveCount(0);
    await feature.getByText('What the result columns mean', { exact: true }).click();
    await expect(feature.getByText(/Scheduled operating receipts minus operating payments/)).toBeVisible();
    await feature.getByRole('button', { name: 'Clear column filters' }).click();
    await expect(feature.getByText('Showing 1–50 of 59 combinations.')).toBeVisible();
    await expect(feature.getByLabel('Meets break-even only', { exact: true })).toBeChecked();

    await expect(feature.getByLabel('Window start month', { exact: true })).toHaveValue('2026-01');
    await expect(feature.getByLabel('Window length', { exact: true })).toHaveValue('1');
    await feature.getByLabel('Window start month', { exact: true }).selectOption('2026-02');
    await feature.getByLabel('Window length', { exact: true }).selectOption('3');
    await feature.getByLabel('Break-even balance', { exact: true }).fill('1000000000');
    await feature.getByRole('button', { name: 'Add financing payment', exact: true }).click();
    const repayment = feature.getByRole('group', { name: 'Flow 3', exact: true });
    await repayment.getByLabel('Flow name', { exact: true }).fill('Financing repayment');
    await expect(repayment.getByLabel('Flow type', { exact: true })).toHaveValue('repayment');
    await repayment.getByLabel('Frequency', { exact: true }).selectOption('once');
    await repayment.getByLabel('Amount', { exact: true }).fill('300');
    await repayment.getByRole('button', { name: 'Timing · Scenario timeframe' }).click();
    await repayment.getByLabel('Activity date', { exact: true }).fill('2026-04-01');
    await firstRange.getByLabel('Test to', { exact: true }).fill('3');
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByText(/3 of 4 combinations meet break-even.*2026-02 to 2026-04.*repayments excluded/)).toBeVisible();
    await expect(feature.getByText(/Cash balance check:.*Short by/)).toBeVisible();
    await feature.getByLabel('Include financing repayments', { exact: true }).check();
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByText(/1 of 4 combinations meet break-even.*2026-02 to 2026-04.*repayments included/)).toBeVisible();
    await feature.getByLabel('Meets break-even only', { exact: true }).check();
    await expect(comparison.getByRole('button', { name: 'Preview Customers: 3 · Monthly fee: 100', exact: true })).toBeVisible();

    await feature.getByLabel('Window start month', { exact: true }).selectOption('2026-12');
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByRole('status')).toContainText('full months inside the scenario timeframe');
    await feature.getByLabel('Window start month', { exact: true }).selectOption('2026-02');

    const secondRange = feature.getByRole('group', { name: 'Test range 2', exact: true });
    await firstRange.getByLabel('Objective', { exact: true }).selectOption('minimize');
    await secondRange.getByLabel('Objective', { exact: true }).selectOption('minimize');
    await repayment.getByLabel('Amount', { exact: true }).fill('1000');
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await feature.getByLabel('Meets break-even only', { exact: true }).check();
    await expect(feature.getByText('No combinations meet the break-even condition.')).toBeVisible();
    await expect(comparison.locator('tbody tr')).toHaveCount(0);
    await expect(feature.getByText('No tested combination meets break-even.', { exact: false })).toBeVisible();

    await feature.getByLabel('Include financing repayments', { exact: true }).uncheck();
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByText(/Priority: Minimize Customers → Minimize Monthly fee/)).toBeVisible();
    await expect(feature.getByText(/Customers: 2 · Monthly fee: 100 · .* net\./)).toBeVisible();
    await secondRange.getByRole('button', { name: 'Move up' }).click();
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByText(/Priority: Minimize Monthly fee → Minimize Customers/)).toBeVisible();
    await expect(feature.getByText(/Monthly fee: 50 · Customers: 3 · .* net\./)).toBeVisible();
    await feature.getByRole('button', { name: 'Preview best combination' }).click();
    await expect(feature.getByRole('heading', { name: 'Preview · Monthly fee: 50 · Customers: 3' })).toBeVisible();
    await firstRange.getByLabel('Objective', { exact: true }).selectOption('maximize');
    await feature.getByRole('button', { name: 'Test range', exact: true }).click();
    await expect(feature.getByText(/Monthly fee: 100 · Customers: 2 · .* net\./)).toBeVisible();
    await feature.getByRole('button', { name: 'Save setup' }).click();
    await waitForScenario(page, scenario => scenario.planning.businessModel?.testRanges[0]?.objective === 'maximize');
    await page.reload();
    await expect(firstRange.getByLabel('Objective', { exact: true })).toHaveValue('maximize');
    await expect(secondRange.getByLabel('Objective', { exact: true })).toHaveValue('minimize');

    await secondRange.getByLabel('Test to', { exact: true }).fill('1000000');
    const run = feature.getByRole('button', { name: 'Test range', exact: true });
    await run.click();
    await expect(feature.getByRole('status')).toContainText(/Testing .* combinations/);
    await feature.getByRole('button', { name: 'Cancel test', exact: true }).click();
    await expect(feature.getByRole('status')).toContainText('Range test canceled');
    await expect(run).toBeEnabled();
  });

  test('keeps saved startup flows out of the Workshop editor and preview without deleting them', async ({ page }) => {
    const scenario = await currentScenario(page);
    await page.evaluate(async ({ id, cashAccountId }) => {
      const { saveWorkshopSetup } = await import('/js/app/managers/scenario-manager.js');
      await saveWorkshopSetup(id, { strategy: 'business', businessModel: {
        cashAccountId,
        flows: [
          { name: 'Legacy setup purchase', kind: 'investment', frequency: 'once', rate: '500' },
          { name: 'Service receipts', kind: 'revenue', frequency: 'once', rate: '100' }
        ]
      } });
    }, { id: scenario.id, cashAccountId: scenario.accounts.find(account => account.name === 'Checking').id });
    await page.reload();
    const feature = page.locator('[data-business-model]');
    const flow = feature.getByRole('group', { name: 'Flow 1', exact: true });
    await expect(flow.getByLabel('Flow name', { exact: true })).toHaveValue('Service receipts');
    await expect(feature.getByRole('group', { name: 'Flow 2', exact: true })).toHaveCount(0);
    await expect(flow.getByLabel('Flow type', { exact: true }).locator('option[value="investment"]')).toHaveCount(0);
    await expect(feature.getByText(/Previously saved startup and investment flows are retained/)).toBeVisible();
    await feature.getByRole('button', { name: 'Preview projections', exact: true }).click();
    const january = feature.getByRole('table', { name: 'Monthly cash flow and projected closing balances' })
      .getByRole('row', { name: /^2026-01/ });
    await expect(january.getByRole('cell').last()).toContainText('100');
    await feature.getByText('Review proposed Plan Rules (1)', { exact: true }).click();
    await expect(feature.getByRole('table', { name: 'Proposed account movements' })).not.toContainText('Legacy setup purchase');
    await flow.getByLabel('Flow name', { exact: true }).fill('Updated service receipts');
    await feature.getByRole('button', { name: 'Save setup', exact: true }).click();
    await waitForScenario(page, saved => saved.planning.businessModel.flows.some(row => row.name === 'Updated service receipts') &&
      saved.planning.businessModel.flows.some(row => row.kind === 'investment' && row.rate === '500'));
  });

  test('keeps zero-activity cases out of passing results and break-even recommendations', async ({ page }) => {
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('business');
    const feature = page.locator('[data-business-model]');
    await feature.getByRole('button', { name: 'Business cash account', exact: true }).click();
    await page.locator('.selection-dialog').getByRole('option', { name: /^Checking\b/ }).click();
    await feature.getByRole('button', { name: 'Add variable', exact: true }).click();
    await feature.getByLabel('Variable name', { exact: true }).fill('Operating amount');
    await feature.getByLabel('Default value', { exact: true }).fill('100');
    for (const [index, kind, name] of [[1, 'revenue', 'Receipts'], [2, 'cost', 'Expenses']]) {
      await feature.getByRole('button', { name: `Add ${kind}`, exact: true }).click();
      const flow = feature.getByRole('group', { name: `Flow ${index}`, exact: true });
      await flow.getByLabel('Flow name', { exact: true }).fill(name);
      await flow.getByLabel('Rate or amount variable', { exact: true }).selectOption({ label: 'Operating amount' });
    }
    await feature.getByLabel('Variable to test', { exact: true }).selectOption({ label: 'Operating amount' });
    await feature.getByLabel('Test from', { exact: true }).fill('0');
    await feature.getByLabel('Test to', { exact: true }).fill('100');
    await feature.getByLabel('Test step', { exact: true }).fill('100');
    await feature.getByLabel('Objective', { exact: true }).selectOption('minimize');
    const run = feature.getByRole('button', { name: 'Test range', exact: true });
    await run.click();
    const grid = feature.getByRole('table', { name: 'Compare test values' });
    await expect(feature.getByText(/1 of 2 combinations meet break-even · 1 with no operating activity/)).toBeVisible();
    await expect(grid.locator('tbody')).toContainText('No operating activity');
    await expect(grid.locator('tbody')).toContainText('Meets target');
    await feature.getByRole('button', { name: 'Preview best combination' }).click();
    await expect(feature.getByRole('heading', { name: 'Preview · Operating amount: 100' })).toBeVisible();
    await feature.getByLabel('Meets break-even only', { exact: true }).check();
    await expect(grid.locator('tbody tr')).toHaveCount(1);
    await expect(grid.locator('tbody')).not.toContainText('No operating activity');
    await feature.getByLabel('Meets break-even only', { exact: true }).uncheck();
    await grid.getByLabel('Filter Break-even result', { exact: true }).selectOption('inactive');
    await feature.getByRole('button', { name: 'Apply column filters' }).click();
    await expect(grid.locator('tbody tr')).toHaveCount(1);
    await expect(grid.locator('tbody')).toContainText('No operating activity');
    await feature.getByLabel('Test to', { exact: true }).fill('0');
    await run.click();
    await expect(feature.getByText(/No tested combination meets break-even/)).toBeVisible();
    await expect(feature.getByRole('button', { name: 'Preview best combination' })).toHaveCount(0);
  });

  test('creates and selects a new business account without losing unsaved Workshop inputs', async ({ page }) => {
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('business');
    const feature = page.locator('[data-business-model]');
    await feature.getByRole('button', { name: 'Add revenue', exact: true }).click();
    await feature.getByLabel('Flow name', { exact: true }).fill('Unsaved revenue flow');
    await feature.getByRole('button', { name: 'Counterparty account', exact: true }).click();
    await page.locator('.selection-dialog').getByRole('option', { name: /Add new account/ }).click();
    await page.locator('.modal-quick-account').getByLabel('Name', { exact: true }).fill('New workshop counterparty');
    await page.getByRole('button', { name: 'Use Account', exact: true }).click();
    await expect(feature.getByRole('button', { name: 'Counterparty account', exact: true }))
      .toContainText('New workshop counterparty');
    await expect(feature.getByLabel('Flow name', { exact: true })).toHaveValue('Unsaved revenue flow');
    await feature.getByRole('button', { name: 'Business cash account', exact: true }).click();
    await expect(page.locator('.selection-dialog').getByRole('option', { name: /^New workshop counterparty/ })).toBeVisible();
    await page.locator('.selection-dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await feature.getByRole('button', { name: 'Save setup' }).click();
    await waitForScenario(page, scenario => {
      const account = scenario.accounts.find(entry => entry.name === 'New workshop counterparty');
      return account && Number(scenario.planning.businessModel?.flows[0]?.counterpartyId) === account.id;
    });
  });

  test('creates a Goal Contribution account with its amount and date in the same picker', async ({ page }) => {
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('goal-contribution');
    await page.getByRole('button', { name: 'Goal Account', exact: true }).click();
    await page.locator('.selection-dialog').getByRole('option', { name: /Add new account/ }).click();
    const modal = page.locator('.modal-quick-account');
    await modal.getByLabel('Name', { exact: true }).fill('New savings target');
    await modal.getByLabel('Goal Amount', { exact: true }).fill('1500');
    await modal.getByLabel('Goal Date', { exact: true }).fill('2026-12-15');
    await modal.getByRole('button', { name: 'Use Account', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Goal Account', exact: true })).toContainText('New savings target');
    await waitForScenario(page, scenario => scenario.accounts.some(account =>
      account.name === 'New savings target' && account.goalAmount === 1500 && account.goalDate === '2026-12-15'));
  });

  test('can create a funding account directly from a Workshop constraint', async ({ page }) => {
    const card = page.locator('#adv-constraints-panel .grid-summary-card').first();
    await card.locator('.grid-summary-card-summary').click();
    await card.getByRole('button', { name: 'Constraint account', exact: true }).click();
    await page.locator('.selection-dialog').getByRole('option', { name: /Add new account/ }).click();
    const modal = page.locator('.modal-quick-account');
    await modal.getByLabel('Name', { exact: true }).fill('New Workshop funding');
    await modal.getByRole('button', { name: 'Use Account', exact: true }).click();
    await waitForScenario(page, scenario => {
      const added = scenario.accounts.find(account => account.name === 'New Workshop funding');
      return added && scenario.advancedGoalSettings.constraints.fundingAccountId === added.id;
    });
  });

  test('refreshes Generate Plan after a plan rule changes', async ({ page }) => {
    await page.locator(
      '#generatePlanSection button[title="Solve — calculate suggested plan rules"]'
    ).click();
    await expect(page.locator('#adv-goal-solution-totals'))
      .toContainText('Suggested Plan Rules');

    await page.evaluate(async () => {
      const { create } = await import('/js/app/managers/transaction-manager.js');
      const data = JSON.parse(window.localStorage.getItem('ftrack:app-data') || '{}');
      const scenarioId = Number(
        data?.uiState?.lastScenarioId || data?.scenarios?.[0]?.id || 0
      );
      await create(scenarioId, {
        primaryAccountId: 1,
        secondaryAccountId: 2,
        transactionTypeId: 2,
        amount: 25,
        effectiveDate: '2026-02-01',
        description: 'Goal refresh regression rule',
        recurrence: {
          recurrenceType: 4,
          startDate: '2026-02-01',
          endDate: null,
          interval: 1,
          dayOfMonth: 1
        }
      });
    });

    await expect(page.locator('#adv-goal-solution'))
      .toContainText('Configure goals and constraints');
    await waitForScenario(page, (scenario) => scenario.transactions.some(
      (transaction) => transaction.description === 'Goal refresh regression rule'
    ), 'plan rule persisted before Generate Plan refreshed');
  });

  test('offers and persists all four solver strategies', async ({ page }) => {
    const selector = page.getByLabel('Scenario setup strategy', { exact: true });
    await expect(selector.locator('option')).toHaveCount(6);

    const strategies = [
      { value: 'priority-cascade', label: 'Priority Cascade', allocation: 'cascade', payoff: 'priority' },
      { value: 'snowball', label: 'Debt Snowball', allocation: 'cascade', payoff: 'snowball' },
      { value: 'avalanche', label: 'Debt Avalanche', allocation: 'cascade', payoff: 'avalanche' },
      { value: 'balanced', label: 'Balanced Monthly', allocation: 'parallel', payoff: 'priority' }
    ];

    for (const strategy of strategies) {
      await selector.selectOption(strategy.value);
      await waitForScenario(page, (scenario) =>
        scenario.advancedGoalSettings.strategy === strategy.value &&
        scenario.advancedGoalSettings.allocationStrategy === strategy.allocation &&
        scenario.advancedGoalSettings.payoffOrder === strategy.payoff,
        `${strategy.label} saved`);
      await expect(selector).toHaveValue(strategy.value);
      await expect(page.locator('#generatePlanSection .goal-workshop-strategy-badge'))
        .toHaveText(strategy.label);
    }
  });

  test('persists avalanche strategy and a contractual goal minimum', async ({ page }) => {
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('avalanche');
    await waitForScenario(page, (scenario) =>
      scenario.advancedGoalSettings.strategy === 'avalanche' &&
      scenario.advancedGoalSettings.allocationStrategy === 'cascade' &&
      scenario.advancedGoalSettings.payoffOrder === 'avalanche',
      'avalanche strategy saved');

    await expect(page.locator('#generatePlanSection .goal-workshop-strategy-badge'))
      .toHaveText('Debt Avalanche');

    const goalCard = page.locator('#adv-goals-panel .grid-summary-card').first();
    await goalCard.locator('.grid-summary-card-summary').click();
    await goalCard.getByLabel('Contractual Minimum / Month', { exact: true }).fill('125');
    await goalCard.getByLabel('Contractual Minimum / Month', { exact: true }).blur();

    await waitForScenario(page, (scenario) =>
      Number(scenario.advancedGoalSettings.goals[0].minimumMonthlyAmount) === 125,
      'contractual minimum saved');
  });

  test('solves a pay-down snowball and creates phased schema-valid rules', async ({ page }) => {
    await page.evaluate(async () => {
      const ScenarioManager = await import('/js/app/managers/scenario-manager.js');
      const data = JSON.parse(window.localStorage.getItem('ftrack:app-data') || '{}');
      const scenarioId = Number(data?.uiState?.lastScenarioId || data?.scenarios?.[0]?.id || 0);
      const scenario = data.scenarios.find((item) => Number(item.id) === scenarioId);
      await ScenarioManager.update(scenarioId, {
        transactions: scenario.transactions.filter((transaction) => transaction.id !== 1003),
        advancedGoalSettings: {
          strategy: 'snowball',
          allocationStrategy: 'cascade',
          payoffOrder: 'snowball',
          constraints: {
            fundingAccountId: 1,
            maxOutflowPerMonth: 200,
            lockedAccountIds: [],
            maxMovementByAccountId: {},
            minBalanceFloorsByAccountId: {}
          },
          goals: [
            {
              id: 'pay-card',
              priority: 1,
              type: 'pay_down_by_date',
              accountId: 3,
              targetAmount: 0,
              startDate: '2026-01-01',
              endDate: '2026-12-31'
            },
            {
              id: 'grow-savings',
              priority: 2,
              type: 'reach_balance_by_date',
              accountId: 2,
              targetAmount: 700,
              startDate: '2026-01-01',
              endDate: '2026-12-31'
            }
          ]
        }
      });
      window.location.reload();
    });

    await selectWorkflow(page, 'Workshop');
    await page.locator('#generatePlanSection button[title="Solve — calculate suggested plan rules"]').click();

    await expect(page.locator('#adv-goal-solution-totals')).toContainText('Plan ready to apply');
    await expect(page.locator('#adv-goal-solution')).toContainText('Credit Card');
    await expect(page.locator('#adv-goal-solution')).toContainText('Savings Goal');

    const applyButton = page.locator('#generatePlanSection button[title="Apply — add plan rules to this scenario"]');
    await expect(applyButton).toBeEnabled();
    await applyButton.click();

    await waitForScenario(page, (scenario) => {
      const generated = scenario.transactions.filter((transaction) =>
        transaction.tags?.includes('adv-goal-generated')
      );
      return generated.length >= 2 && generated.every((transaction) =>
        !Object.prototype.hasOwnProperty.call(transaction, 'status')
      );
    }, 'schema-valid phased cascade rules applied');

    const validation = await page.evaluate(async () => {
      const { validateAppData } = await import('/js/app/services/validation-service.js');
      const data = JSON.parse(window.localStorage.getItem('ftrack:app-data') || '{}');
      return validateAppData(data);
    });
    expect(validation.isValid).toBe(true);
  });

  test('refreshes simple Generate Plan after an account goal input changes', async ({ page }) => {
    await page.getByLabel('Scenario setup strategy', { exact: true }).selectOption('goal-contribution');

    const goalOption = page.locator('#goal-account-select option[value="2"]');
    await expect(goalOption).toBeAttached();
    await expect.poll(async () => {
      const text = await goalOption.textContent();
      return (String(text || '').split(' by ')[0].match(/\d/g) || []).join('');
    }).toContain('250000');

    await page.evaluate(async () => {
      const { update } = await import('/js/app/managers/account-manager.js');
      const data = JSON.parse(window.localStorage.getItem('ftrack:app-data') || '{}');
      const scenarioId = Number(
        data?.uiState?.lastScenarioId || data?.scenarios?.[0]?.id || 0
      );
      await update(scenarioId, 2, { goalAmount: 3100 });
    });

    await expect.poll(async () => {
      const text = await goalOption.textContent();
      return (String(text || '').split(' by ')[0].match(/\d/g) || []).join('');
    }, { message: 'Generate Plan shows the persisted account goal amount' })
      .toContain('310000');
  });
});
