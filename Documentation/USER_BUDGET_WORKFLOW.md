# Plan & Actuals Workflow

## 1.0 Purpose

1.1 Every main workflow uses one transaction-based plan. Recurring and one-time
transaction rules define the plan, dated occurrences capture period
adjustments and actuals, and projections resolve both automatically.

1.2 You no longer generate or clear a separate Budget dataset.

## 2.0 Open Budget Planning

2.1 Go to Forecast, select **General**, then select **Period** in Plan &
Actuals for budget entry and tracking. Select **Recurring** in the same card
for reusable rules. General replaces the former Budget navigation preset and
adds its summary totals without creating a second copy of the plan.

Funds, Debt Repayment, and Goal Workshop use the same Plan & Actuals data when
their specialized views are useful.

2.2 Create or select a scenario and add the accounts used by its money movements.

2.3 Use the **Plan & Actuals** card to switch between:

- **Period**: the live occurrence plan and actuals for a selected period.
- **Recurring**: the reusable transaction rules that produce future occurrences.
- **Chart**: a line chart of daily planned and actual net movement in the selected
  period. Use **Lines** to show Planned, Actual, or Both. The account, history,
  exception and what-if snapshot filters still apply. Chart selection survives
  a reload. Outgoing amounts are negative; this is movement, not account balance.
  Actual payment lines use their own dates, including partial payments. Skipped
  entries do not contribute. Switch back to Period to edit transactions.

## 3.0 Build and Adjust the Plan

### Partial payments in the existing item editor

Enter **Actual amount** on a planned transaction and leave **Payment complete**
unticked, then Save. The recorded actual is retained while the unpaid portion
stays in Open Commitments. For a 1,000 plan and 400 paid, actual is 400, still
open is 600, and forecast is 1,000. Cards show Partial/Open and the detail grid
has a Still Open column. An open actual appears in both planned and actual
filters because it has recorded money and an unfinished payment.

Add further paid line items in the same editor. They add to actuals without
changing the planned amount or the original planned line-item breakdown.
Tick Payment complete when finished, even if the final payment is less than the
plan; doing so releases the remaining commitment. Unticking it reopens the
payment without erasing actuals. The existing Actual checkbox's undo action and
Planned (undo actual) still explicitly remove recorded actuals when intended.

Existing actuals remain completed after upgrading. Statement Add line item
preserves an open payment; Add actual + close plan adds the final payment to
prior partial amounts and completes it. Projections include the paid amount and
remaining commitment once, on their actual and planned/forecast dates.

3.1 In **Recurring**, create or edit repeating income, bills, transfers, tags, recurrence, periodic adjustments, and split components. Every recurring edit requires **This and future** or **Entire series** scope.

3.1.1 Split rules use the shared split editor. Scoped changes keep the
component set, grouping metadata, recurrence, and linked account-group/rate
details together as a new future segment or an entire-series revision.

Use **Create recurring account allocation** for one recurring intent with
several destination accounts. Allocation components remain separate account
movements that share one recurring rule group.

3.1.2 Use **Duplicate recurring rule** to copy a normal rule or its entire
split set. Use **End recurring series** to stop it before the next unresolved
occurrence. Ending a series keeps prior actuals, skips, and frozen baselines;
protected future actuals, skips, and baseline snapshots remain as independent
one-time history while unresolved future plans are removed.

Period cards expose the same distinction directly: remove only the selected
occurrence, or delete the linked recurrence from that occurrence forward.

3.2 In **Period**, click **Add item** to enter a one-time planned or actual
movement. Use the normal **+ Add item** action, or edit any existing Period
item, to record individual line items inside that transaction. **+ Add line item** captures a
date, description, and amount; the transaction total is the sum of its line
items. Recurrence is optional and independent from itemization.

3.3 Each Period item shows:

- Status, effective date, and repeat information.
- A direction-aware money movement. Money In flows from the secondary/source
  account into the primary/receiving account; Money Out flows from the
  primary/source account to the secondary/receiving account.
- The description on its own line below the movement.
- Baseline, Current plan, Actual, and Variance.

3.4 Use **Edit item** and choose the intended scope:

- **This occurrence only** changes only the selected period item.
- **This and future** starts a new rule segment at the selected occurrence.
- **Entire series** changes the current and future segments in the series.

3.5 Changing Repeat on a linked rule automatically selects **This and future**, because recurrence cannot be changed for only one occurrence.

3.6 Use **Duplicate item** to create a new one-time planned copy.

3.7 Use **Repeat going forward** on a manual item to turn future repetitions into a recurring rule while preserving the original occurrence.

## 4.0 Track Actuals

4.1 Tick **Actual** for a planned item, or edit it and choose Actual to enter a
different amount or date. Actual items remain editable: primary account,
secondary account, movement, description, amount, line items, and Repeat can
be corrected. Repeat changes made from an actual apply only to future
occurrences.

4.1.1 Untick an Actual item, or choose **Planned (undo actual)** in its editor,
to restore it to planned. This clears its actual amount and actual date while
keeping the transaction and its current details.

4.2 Marking Actual captures that item's comparison baseline without closing the month.
Open **History** to close an exact period, inspect annual or overlapping legacy
markers, review individually captured baselines, reopen one period, clear an
individual baseline group, or clear all baseline history.

4.3 Click **Skip this occurrence** when a planned event will not happen. Use
**Restore to planned** directly on the skipped card if it becomes active again.
Use **Delete transaction permanently** only when a one-time transaction should
be removed completely. For recurring items, use **Delete this and future
occurrences**.

4.4 Add a manual Actual when an unexpected cost or income was not in the plan. Its baseline and current plan are zero, so it appears as an unplanned actual.

4.5 Period totals compare:

- Baseline net.
- Current plan net.
- Actual net.
- Open commitments.
- Forecast net.
- Actual versus baseline and current plan.
- Unplanned actuals.

## 5.0 Projections

5.1 Projections always build from the same resolved occurrence timeline used by Plan & Actuals.

5.2 A plan or actual change refreshes Plan & Actuals immediately, marks projections stale, and automatically regenerates projections after a short debounce.

5.3 The Projections header shows **Current**, **Stale · refreshing**, or **Pending**.

5.4 A matching actual replaces its planned occurrence. Skipped items are excluded. Overdue open commitments can be carried forward according to the projection configuration.

5.5 In **Display**, choose **Balance trend** for closing balances or **Money
in/out trend** for per-period flows. The latter has a **Lines** selector for
Money in, Money out, or Both; money out is shown below zero. Use the existing
account/group and period filters, including All periods for the full scenario.
Table and Cash flow (bars) remain available. Charts are read-only and show the
same generated projection data; refresh stale projections before comparing.

### Trend view implementation handoff (published)

Implemented in the existing `/Users/jay/gr/ftrack` checkout on
`codex/persistent-agent-connections`, continuing from `893a41f` so the pending
six-month agent pairing work is preserved. Production base is `cbd88ab`.
The shared SVG renderer and presentation-only aggregations do not change
financial records, calculation rules, schema version or Firebase rules. The
checkout is retained for testing and the next authorized promotion; no linked
worktree or cleanup of user files was needed.
These chart changes were published with the agent and schema-50 sync changes at
application source `9f980f5`; GitHub Pages run `50751730447` succeeded and checked
live chart files matched their tested source hashes.
Validation: all 182 browser tests and 281 unit tests passed, with one existing
Firebase emulator unit test skipped. Build smoke and workflow QC passed. The
browser coverage includes line selection, reload persistence, phone layout,
signed outgoing values and switching between chart/card/table presentations.

## 6.0 Period Controls

6.1 Use View to switch between Day, Week, Month, Quarter, and Year.

6.2 Use Period and the previous/next controls to move through the scenario window.

6.3 Open **Account** to launch the account dialog. Use the separate **Account
Type** or **Account Group** filter, optionally search, and then choose the
account without reopening the control. The filter and account are remembered
per scenario. These filters narrow the accounts available for selection;
**Group By** separately organizes displayed items by status, movement, or
repeat pattern.

6.4 Use **Plan & Actuals (Detail)** when a table is more useful than summary
cards. Its **Recurring** selector renders a full rule-segment table with safe
scoped actions. **Period** renders a full resolved-occurrence table with dates,
statuses, movements, descriptions, comparison amounts, forecast contribution,
variances, and actions.

## 7.0 Troubleshooting

### Data Check: zero amounts are valid

Zero is a valid amount for recurring and one-time transaction rules. A zero
plan contributes no planned money movement; it may still receive a nonzero
actual. Data Check preserves zero-value rules and does not require them to be
edited or removed before upgrading, importing, or syncing.

For missing, malformed, nonfinite, or negative amounts, use **Review invalid
planned amounts** in the upgrade review. The form shows accounts, dates,
recurrence, and stored-reference counts. Enter the intended nonnegative value
(including zero), then **Preview amount corrections**. No amount is guessed.
Partial corrections leave remaining errors blocked.

If an invalid rule is genuinely unused, choose **Remove unused rule** and confirm.
The checker refuses to remove rules referenced by history, statements, budgets,
splits, or recurrence lineage. Originals are retained in the repair audit and
before/after report. No recorded actuals or captured baselines are changed.
Once validation passes, explicitly apply the reviewed upgrade. Until then,
browser storage and the uploaded source remain unchanged. A valid zero is
neither an error nor a reason to invent a minimum amount. Malformed or missing
values are not silently converted to zero.

### Virtual budgets: nested allowances and spending

Edit the account itself in Accounts: click its card, or expand its row in
Accounts (Detail). **Account behavior & budget** is part of that existing editor.
This is separate from accounting type and account groups: all accounts remain
in the same account list.

1. Set **Account behavior** to **Virtual**, choose **Virtual from**, and use
   **Save account behavior**. Confirm only after reviewing the cutover warning. Earlier
   transactions and actuals are not rewritten. From the chosen date the account
   is an allowance, not extra cash or an asset in financial totals.
2. In **Budget period**, choose **New allocation**, its funding parent, and the
   inclusive budget dates. These dates do not need to match statement dates.
   Non-calendar windows also appear as **Budget [dates]** in the Period selector,
   so you can review the entire allocation window together.
3. Choose **Fixed limit** to set a top-down allowance, or **Calculated from
   detail plans** to build the allowance from the selected shop/sub-budget plans.
4. Select the ordinary Money Out funding transaction from parent to Virtual
   account. If none exists, **Create funding transaction** creates a one-time
   planned allocation; it refuses to duplicate an existing candidate.
5. Include the detailed transactions in the grid and save. For nested budgets,
   configure the parent first, then the child with the same budget window.
   Each Virtual account has one funding parent, but parents may have several
   children. Direct purchases from a Standard account remain independent.

For example, a fixed Running Costs allowance of 2,000 with shop actuals of 650
shows 1,350 remaining. Editing shop line items updates all linked ancestors.
New purchases entered with that Virtual primary account join its configured
period automatically. Existing unchecked transactions are not silently enrolled.
Child summaries and their lines are never added together as extra expenses.

New accounts can also be marked Virtual in the existing quick-add account form.
Set their budget periods after saving the account. A transaction's **Edit budget
account** shortcut opens this same account editor; there is no separate Virtual
budgets toolbar/settings destination. Data Check retains its reviewed draft
repair flow using the shared budget fields, with no cache writes until Apply.

The funding card's actual is read-only and may show **partial**. Edit the shop
transactions, not a competing actual on the allocation. Use **Close period** to
release unused commitments and **Reopen** for corrections. Spending does not
close or lock a period. Rollover is off: each period has its own allocation.
Use a new allocation for another reporting window; there is no implicit carry.

For fixed limits, the forecast retains actual spending plus the larger of the
remaining allowance and known detail commitments. This prevents a small limit
from hiding a known overrun. Calculated budgets use outstanding detail plans.
Refunds reduce spending. Virtual allowances are excluded from cash, NAV,
investment ownership and bank interest calculations.

To repair imported or cached links, open **Data Check → Current Browser Data**
or upload JSON, then **Review Virtual Budget Links**. Select the scenario and
allocation, remove stale links, select replacements, and save the draft. The
checker shows before/after changes and will not apply invalid data. Download
the change report and explicitly apply once validation passes. Advanced
configuration repair is available for malformed collections. No source
transactions are removed by changing allocation membership.

Period what-if snapshots recalculate rollups independently of the live budget.
They capture their own allocation settings. Expand a funding card in a what-if
to change its allowance without changing the live budget.
Workshop remains a planning tool: changing a saved solver setup does not
rewrite existing allocations or actuals. Select Standard accounts for financial
cash and balance-based break-even checks, not Virtual allowances.

7.1 If Period is empty, confirm that rules or manual items overlap the selected period and that the scenario has accounts.

7.2 If Recurring is empty, add a transaction rule with the plus action. Recurring shows all active rule segments by default.

7.3 If an item reports that it needs review, inspect the resolver diagnostic tooltip and repair duplicate, invalid-date, or missing-account data.

7.4 If projections show Stale, wait for automatic refresh or use **Refresh projections now**.
