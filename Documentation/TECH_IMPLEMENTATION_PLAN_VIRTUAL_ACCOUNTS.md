# Standard and Virtual Account Behavior Plan

- Status: Implemented and deployed to production; ready for user testing
- Owner and decision maker: Jay
- Updated: 2026-11-30
- Repository: BicycleJeanre/ftrack
- Source branch: dev
- Implementation baseline: 0d4c87b
- Scope: Completed Standard/Virtual behavior integration, published to production after explicit authorization.

### Account-editor integration follow-up (published)

The user requested that related controls live in existing account forms rather
than a separate management destination. This follow-up is implemented on
`codex/account-virtual-editors`, based on `origin/main` at `92114a1`, in the
existing `/Users/jay/gr/ftrack` checkout. No linked worktree was created.

Summary account forms and expanded detail rows now contain behavior conversion,
period funding/detail links, fixed/calculated allowances and close/reopen.
Quick creation includes behavior. Transaction budget shortcuts open the matching
account and allocation in Accounts (Detail). The old toolbar destination is
removed; checker draft repair retains the shared fields and explicit Apply.
No schema, calculation contract, Firebase rules or live financial data changed.

Validation: 266 unit tests passed, one existing emulator test skipped; 175
browser tests passed in the full run, with one timing-sensitive performance
check exceeding its threshold by 399 ms. That check passed unchanged in its
focused rerun together with the account tests (6 passed). Final inline-budget
tests passed (5), including phones, conversion cancellation, draft preservation,
calculated budgets, quick creation and checker repairs. Build smoke and workflow
QC passed. This follow-up was subsequently published with the partial-payment
addition described below.

### Partial-payment addition on the same branch (published)

The subsequent user request adds recorded actuals without completing a payment.
This uses optional `paymentComplete` on canonical actual occurrences: false
retains `max(plan - paid, 0)` as an open commitment; absent/true stays completed.
Paid amounts, completion and period-baseline closure are separate concepts.
The existing transaction editor now has Payment complete, partial/open card
labels, and Still Open in the detail grid. Both status filters include open
actuals; line items update paid totals without changing the planned breakdown.
Closing releases the unpaid remainder; reopening does not undo recorded money.

This addition does require schema 49 and matching Firestore rules on promotion.
Schema-48 actuals remain completed and existing financial records are preserved.
Projections post paid and outstanding parts once, on their respective dates.
Calculated/nested envelopes include partial detail commitments. Statement lines
preserve open state; Add actual + close appends the final payment to prior
partials. MCP uses the same managers through prepare/review/apply.

Validation: the full browser suite passed 179 tests; focused phone/editor and
legacy upgrade checks passed as well. All 278 unit tests, build smoke and workflow
QC passed, with the existing emulator test still skipped pending Java. Testing
did not modify live financial data or production rules.

After explicit user approval, production main was fast-forwarded from `92114a1`
to `5a3d56a`, including account-editor commit `9dc995f`. The matching schema-49
Firestore rules compiled and were published to `ftrack-f7c0b` before the app.
GitHub Pages run `50599900005` succeeded. SHA-256 comparisons matched all seven
checked live files: schema helper, payment helper, occurrence manager, Accounts
grid, shared Virtual account editor, Plan & Actuals grid and projection engine.
No financial records or authentication users were edited by this release.

The existing primary checkout and source branch are retained for user testing
and follow-up fixes. No linked worktree, branch deletion or archive was needed;
the user's unrelated spreadsheet remains untouched. Hard-refresh existing app
tabs before testing or syncing the schema-49 release.

## 1.0 Agreed direction

Introduce one new account behavior, **Virtual**, alongside **Standard**.
A Virtual account represents an internal allocation or derived summary.
Running Costs is the first use case: shop transactions and their line items
determine its detailed planned and actual spending, which rolls up to the
allocation from a funding account.

Keep one account list. Accounting type, account groups, and account behavior
remain independent:

| Concept | Purpose |
| --- | --- |
| Accounting type | Existing Asset, Liability, Equity, Income, and Expense classification |
| Account groups | User-defined reporting/filtering groups; membership does not change financial behavior |
| Standard behavior | Existing transaction-based account calculations |
| Virtual behavior | Explicit allocation relationships and derived planning/tracking measures |

Virtual does not mean merely “not a bank account.” Shops, income accounts,
and existing investment accounts can remain Standard. It is the derivation
of allocation measures that makes an account Virtual.

These are **Core decisions** from the planning discussion. Only these two
behaviors are in scope. Section 5 records the confirmed first-release scope;
the detailed calculation and schema contracts remain **Provisional** until
specified and validated.

## 2.0 Planning and tracking remain separate

Workshop explores assumptions, calculates candidate plans, and compares
solutions. Acceptance must be an explicit handoff into ordinary accounts,
transaction rules, and planned line items. Normal budgeting and actual
tracking must then work without recalculating Workshop assumptions.

Changing a saved Workshop variable must not mutate an accepted budget.
A later solver run produces a new proposal for review and scoped application,
not an overwrite of recorded actuals or historical budgets. Retain the source
setup as reference/provenance, not as a live dependency.

The current Business Model compiler produces candidate rules and previews;
Save setup saves assumptions, not those rules. An explicit business-plan
application workflow must be verified or added separately before claiming
that handoff is available. Virtual-account implementation must not silently
turn Save setup into Apply.

Business planning is not another account behavior. Securities, holdings,
price feeds, investment valuation, and new shared-ownership features are out
of scope. Leave a small extension point for a future valuation behavior;
do not expose unsupported behavior choices or build a generic plugin engine.

## 3.0 Running Costs acceptance example

This is a **Topic-specific example** of the general Virtual behavior.
All figures are illustrative, in one currency and one budget period.

- Main is Standard. Running Costs is Virtual.
- Shop A and Shop B remain Standard destination accounts.
- Main → Running Costs is an allocation, not evidence of a real bank transfer.
- Running Costs → Shop A and Running Costs → Shop B are detailed transactions.
- Shop A has actual lines of R200 and R300; Shop B has an actual line of R150.

| Measure | Fixed allocation example |
| --- | --- |
| Captured baseline | R2,000, unchanged by later line edits |
| Current allowance | R2,000 |
| Actual spending | R650, derived from the linked shop occurrences |
| Remaining allowance | R1,350 |
| Completion | Still open until explicitly closed |

Editing a shop line updates that shop occurrence, the Virtual summary, and
its linked funding allocation for the same period. The allocation's derived
actual is read-only: correct the detailed transaction rather than entering
a second competing actual.

If shop plans total R2,300 under a fixed R2,000 allowance, show R300
over-allocated. That is different from actual overspending. With a calculated
allocation instead, its current allowance follows the R2,300 child plan.

## 4.0 Proposed model contract

### 4.1 Account behavior and effective dates

Add a named account behavior setting, provisionally
`behavior: "standard" | "virtual"`. Missing behavior on existing data resolves
to Standard. Unknown values must produce a checker issue, not be silently
treated as an implemented behavior.

Virtual-specific settings are optional structured configuration, not new
accounting types or specially named groups. Keep calculation dispatch in one
shared domain layer instead of scattering behavior checks through UI handlers.

Changing an existing account's behavior requires a conversion preview with an
effective budget period. The final schema must preserve interpretation of
earlier Standard transactions and captured history; one timeless flag must
not retrospectively reinterpret every occurrence. Define effective-dated
configuration and any captured behavior metadata before the schema phase.

### 4.2 Allocation relationships

Keep the existing primary/secondary account pair on each transaction.
Add explicit allocation-link metadata, not a third money-movement account.
Each relationship identifies the Virtual account, the funding allocation,
eligible detail transactions, and its effective periods.

Resolve links through stable rule/series lineage and period occurrence
identity. A this-and-future revision must not strand its allocations or
reattach past actuals to the replacement rule.

Do not infer membership from account name, group membership, or a shared
shop destination. A direct Main → Shop A payment stays outside Running Costs
unless explicitly assigned. Multiple occurrences between the same pair must
not be collapsed merely because their accounts match.

Reject cycles and ambiguous funding relationships. Count each source
occurrence once within an allocation; count each line once within its
own occurrence. Roll up occurrence totals, not both totals and their lines.
Nested Virtual relationships must preserve leaf provenance so presenting
both parent and child summaries does not multiply the result.

### 4.3 Shared derived measures

Extend the canonical resolution pipeline with one allocation calculation,
consumed by all application surfaces. Return separately named measures for:

- captured baseline and current allowance;
- detailed planned spending and signed actual spending;
- over-allocation, overspending, and remaining allowance;
- remaining forecast commitments and forecast amount;
- fulfillment/closure state and contributing source occurrence keys;
- posting role and eligibility for financial/reporting totals.

Do not represent a Virtual allowance as an additional cash balance or asset.
Source transactions remain authoritative; derived parent actuals must not
be independently editable copies. Cached results must be invalidated after
source edits, line removal, skip/restore, reconciliation, and scoped rule edits.

### 4.4 Partial actuals and forecasts

The current resolver and totals distinguish planned, actual, and skipped.
Simply marking the funding allocation Actual at the first shop purchase
would remove its remaining plan from the forecast. Add partial fulfillment
to the resolved allocation contract before enabling rollups.

An open allocation must expose actual spending and remaining commitments
together. It may show a partial display state without inventing a new stored
occurrence status unless the schema design explicitly requires one.

For the fixed-allowance acceptance example, R650 spent plus R1,350 remaining
must preserve the R2,000 forecast while the period is open. Define the
forecast rule for unplanned/over-budget purchases and child commitments
explicitly; it must never forecast less than spending already recorded.
Closing the period releases unused commitments without erasing its actuals.

### 4.5 Financial posting and reporting

Classify allocation and detail legs explicitly. The funding account receives
the appropriate derived cash impact once; detail legs provide allocation and
payee reporting, not an additional debit to the funding account.

A scoped Main-account view, a Running Costs view, and an all-accounts view
have different perspectives on the same sources. Report summaries and their
underlying detail are not additive expenses. Workshop break-even must count
operating detail once and exclude an additional parent allocation charge.

Exclude Virtual allowances from cash, net worth, and fund NAV. Do not accrue
bank interest on them. Existing Standard-account interest and fees remain
unchanged. Virtual net actuals can be signed after refunds, but canonical
stored transaction amounts remain unsigned with direction encoded separately.

### 4.6 Budget periods and rollover

Use the selected reporting/budget period identity. Statement dates remain an
independent source window, including salary-driven or irregular cutoffs.
Do not assume “November” means calendar November or count a boundary twice.

Rollover is a policy of Virtual behavior, not another behavior or an automatic
cash transfer. Specify separately whether unused allowance and overspending
carry forward. Preserve dated carry provenance. Reopening a prior period or
editing a past source must show the effect on later carry amounts before
changing closed history.

Refunds reduce linked spending. Zero-activity allocations are not completed
spending. Skipped occurrences are excluded from current plan/commitments
without erasing captured baselines. Existing history protections still apply.

## 5.0 Confirmed first-release scope

Jay confirmed the following during the planning review on 2026-11-27.

| Decision | Confirmed first release |
| --- | --- |
| Allowance | Fixed limit or calculated from detailed plan, explicitly selected |
| Funding | One funding parent per Virtual account and period; the parent may be Standard or Virtual |
| Multiple funders | Out of scope initially; preserve an extension point for explicit apportionment later |
| Rollover | Off by default; enable with an explicit carry policy |
| Closure | Deliberate close/reopen with corrections supported; spending never locks a period automatically |
| Past conversion | Future-period cutover; preserve earlier interpretation and snapshots |
| Nested Virtual accounts | Required in the first release; roll planned and actual measures through multiple levels without double-counting |
| Currency | Single currency initially; cross-currency allocation out of scope |

Nesting does not introduce multiple funders: each Virtual account has one
funding parent, while a parent can fund multiple children. For example,
Main → Running Costs → Groceries → Shop is valid. Reject cycles. A leaf
purchase contributes once to each ancestor's scoped summary, never multiple
times to an aggregate financial total. Fixed and calculated budgets must work
at every Virtual level; preserve leaf provenance throughout the chain.

Before coding, settle how remaining commitments interact with fixed limits,
future child purchases, refunds exceeding current-period spending, skipped
parent allocations with live child actuals, and closure corrections. A read-only
example matrix should cover these cases before changing resolver semantics.

## 6.0 Code integration map

| Area | Existing integration points |
| --- | --- |
| Schema and checker | `js/shared/app-data-utils.js`, `js/shared/migration-utils.js`, `js/app/services/validation-service.js`, `data-upgrade-service.js` |
| Commands and history | `account-manager.js`, `transaction-manager.js`, `occurrence-manager.js`, `period-variant-manager.js` under `js/app/managers/` |
| Shared resolution | `js/domain/queries/resolve-scenario-occurrences.js` plus a focused allocation/behavior domain module |
| Forecasts and funds | `js/domain/calculations/projection-engine.js`, `js/domain/utils/fund-utils.js` |
| Period and statement mapping | `js/shared/period-window-utils.js`, `statement-workflow-utils.js`, `js/app/services/statement-service.js` |
| Views and totals | `js/ui/queries/financial-entry-display-rows.js`, `js/ui/transforms/data-aggregators.js`, account/Plan & Actuals grids and summary cards |
| Workshop and agents | `js/domain/calculations/business-model.js`, existing goal solver, `js/app/services/agent-engine.js`, `js/shared/agent-command-catalog.mjs` |
| Persistence and recovery | Existing storage transactions/Web Locks, projection freshness, JSON import/export, Firebase snapshot codec and revisions |

The implementation baseline used schema version 46. The persistence phase now
uses schema 47; see the implementation checkpoints below and TECH_DATA_SCHEMA.md.

## 7.0 Delivery phases and acceptance gates

1. **Specify semantics.** Use the confirmed scope in section 5. Complete
   worked examples, posting versus display roles, nested fixed/calculated
   limits, and partial commitment formulas before changing calculations.
2. **Foundation.** Add behavior/configuration, effective dates, link validation,
   and an extension point. Existing accounts migrate to Standard. Round-trip
   JSON, cloud snapshots, duplication, and period variants without data loss.
3. **Calculation and commands.** Implement one deterministic rollup with
   provenance, partial fulfillment, closure and the chosen rollover policy.
   Do not make it a UI-only total.
4. **Application integration.** Connect account entry, cards, detail grids,
   summary totals, projections, statements, fund reports and MCP commands.
   Preserve shared account pickers, signed movement display and mobile layout.
5. **Conversion and checker.** Preview account conversion and repair invalid
   links through the existing in-app checker. Produce a change report and
   recovery path. Never guess from legacy account names or overwrite originals.
6. **Regression and release.** Test the same examples through UI, projections,
   and MCP. Deploy only after review and explicit release authorization.

Required acceptance cases include the R2,000/R650/R1,350 example, editing
and removing shop lines, independent payments to the same shop, refunds,
skips/restores, over-budget purchases, period cutoffs, closed-period changes,
series revisions, multi-level rollups, mixed fixed/calculated ancestors,
cycles, ambiguous funders, duplicate statement imports,
and recovery after failed validation.

Assert Standard-account numerical parity with the existing fixture suite.
Assert no doubled expenses, cash, NAV, or line-item totals at any aggregation
level. Existing Workshop cases must retain their results without adding a
business-specific behavior. Changing saved solver inputs must not mutate an
accepted plan.

## 8.0 Review and restart

The first-release scope is confirmed, including nesting. Jay authorized
implementation after confirming these choices. Do not reopen confirmed scope
choices merely because their detailed contracts still need engineering.

This planning work reuses the existing dev checkout; it creates no new
worktree. Keep the user's unrelated spreadsheet out of the planning commit.
Preserve this specification on dev for review; do not promote it to main or
deploy it before application integration and release validation are complete.

## 9.0 Implementation checkpoint — calculation foundation

Implemented on the existing dev checkout after implementation authorization:

- `js/domain/calculations/virtual-budget.js`: pure allocation validation and
  deterministic fixed/calculated budget summaries, nested single-parent links,
  captured baselines, explicit closure, refunds, and leaf provenance.
- `js/domain/queries/resolve-scenario-virtual-budgets.js`: read-only adapter to
  the existing canonical occurrence resolver. Configurations are explicit input,
  not yet persisted scenario fields. A partial display window still resolves
  complete intersecting budget periods.
- `tests/unit/virtual-budget.test.mjs`: 18 synthetic-data tests including the
  acceptance example and real canonical occurrence resolution. No live financial
  data was used or committed.

The calculation contract for an open fixed budget is actual spending plus
the larger of its remaining allowance, explicit outstanding child commitments,
and zero. This preserves known future spending even when it exceeds the limit.
Calculated budgets use child plans for their allowance and outstanding child
commitments for their remaining forecast. Closure releases commitments while
preserving actuals. No allowance carries automatically to another period.
Nested funding windows must align; membership follows scheduled budget dates,
not statement dates or delayed actual posting dates.

Summary rows are explicitly non-posting. They must not be appended to existing
transaction arrays and summed as if they were extra transfers. This checkpoint
does not yet change financial posting, NAV, interest, cards, or stored accounts.
It is not a deployable or user-testable Virtual-account feature by itself.

Next implementation checkpoint: effective-dated schema and migrations, storage
round trips, commands, and checker integration. Then wire funding effects and
remaining commitments through projections/reporting, add account and budget
controls, and expose equivalent MCP commands. Preserve existing Standard
results throughout. Deployment/promotion remains a separate authorization.

Workspace retention: reuse the primary FTrack checkout for the remaining work;
no linked worktree or temporary branch was created. Keep the unrelated user
spreadsheet excluded. No further conceptual scope approval is required to
continue these authorized implementation phases.

## 10.0 Implementation checkpoint — persistence and checker

Schema 47 now persists account behavior, conversion effective dates, and
`virtualBudgetAllocations`. The dedicated schema-46 upgrade defaults accounts to
Standard and retains transactions, statement rows/mappings, and historical
migration recovery records. The older 43–45 migration routes remain tested.

`virtual-budget-manager.js` provides atomic save, explicit close/reopen, removal,
and effective-dated conversion commands. Saved allocations reference ordinary
funding occurrences as well as explicit detail occurrence keys. Captured
baselines survive current allowance edits. An active child's parent cannot be
removed, accounts referenced by allocations cannot be deleted, and ordinary
account updates/bulk saves cannot bypass the conversion command.

The existing in-app validation service checks structural allocation issues,
funding occurrence identity/direction, missing sources, currency, cycles, and
conversion windows. Invalid imported links remain visible as validation failures;
they are not silently discarded. A dedicated interactive link-repair UI is still
pending, so this does not complete the checker editing workflow.

Validation at this checkpoint:

- Full unit suite: 240 passed, 0 failed, 1 skipped (Firebase emulator test).
- New persistence tests: 8 passed; synthetic JSON, storage, cloud chunks,
  conversion, nested links, closure, and atomic failure paths.
- Build smoke and all QC workflow suites passed. Documentation index refreshed.
- Firebase rules statically match schema 47. Local emulator validation was
  attempted but could not start because no Java runtime is installed. No
  production Firebase connection, rule deployment, or financial-data access.

Still required before user testing/release: financial posting and projection
integration, Virtual exclusion from cash/NAV/interest, totals/cards/detail grids,
shared account controls, conversion preview and link repair UI, and MCP parity.
Do not expose Virtual creation to normal UI or agent workflows before those
calculations are connected. Deploy updated Firebase rules with the application
release, not ahead of this incomplete feature.

## 11.0 Completion — application integration

The remaining work from checkpoint 10 is implemented on dev:

- One canonical allocation-aware occurrence query supplies cards, detail rows,
  comparisons, projections, and agents. Partial funding rows expose both actual
  spending and remaining commitments without storing a competing parent actual.
- Fixed/calculated nested rollups retain provenance. Overall totals exclude
  non-additive detail/child summaries, while scoped account views still show
  their own incoming allocations and outgoing details.
- Projections post funding impacts once and omit Virtual balances/interest.
  NAV, financial summary cards and fund ownership do not treat allowances as
  assets or investors. Old Standard interpretation remains before conversion.
  Refunds remain signed; overdue forecasts do not charge old actuals again.
- Shared budget fields embedded in the existing Accounts summary/detail editors support
  conversion previews, normal account pickers/quick creation, existing or new
  funding transactions, explicit detail membership, fixed/calculated limits,
  custom reporting windows, close/reopen and link repair. Non-calendar budget
  windows appear in the Period selector. Quick creation includes account behavior;
  Plan & Actuals budget shortcuts open the corresponding account editor. The
  separate Virtual budgets toolbar/management destination has been removed.
- Normal occurrence commands, statement reconciliation and rule edits refresh
  membership/lineage safely. Newly entered Virtual-primary purchases join their
  configured period; uncertain remaps fail rather than guessing. Allocation
  actuals cannot be overwritten by a competing manual actual.
- Data Check opens the same manager against an in-memory review draft. Invalid
  links remain failures until corrected. Before/after reporting compares to the
  original upload/cache; applying remains explicit and validation-gated. Live
  repairs retain previous links in an audit. Advanced draft repair covers
  malformed allocation collections and what-if configurations.
- Period what-if snapshots capture allocation settings independently. Edits to
  their allowances/details recalculate snapshot rollups, not live budgets.
- MCP includes Virtual reads, conversion preview, conversion, allocation save,
  repair, close/reopen, removal and snapshot allowance commands through the same
  managers and the existing prepare/review/apply permission boundary.
- Workshop remains independent plan generation. Cash/balance solvers reject
  Virtual allowances as cash; existing Standard business-model strategies are
  unchanged. Securities/valuation, multiple funders, FX and automatic rollover
  remain outside the confirmed first release.

Verification: 252 unit tests passed (one Firebase emulator test skipped), all QC
workflows and build smoke passed. The full browser suite passed 167 tests;
desktop/phone Virtual manager and draft repair screenshots were visually checked
using synthetic data. The local MCP browser test now uses an isolated loopback
port rather than competing with the user's running helper. Final full-suite
results are recorded in the completion commit/handoff.

Firebase emulator execution still requires a Java runtime on this host. Static
schema/rules consistency checks pass; no production rules or financial records
were changed. Release must deploy the already-updated schema-47 Firebase rules
with the app after user testing/authorization. This task does not promote main.

Workspace: existing primary checkout on dev, based on checkpoint `6ca0292`;
no new branch/worktree. Preserve the user's unrelated spreadsheet. Retain this
checkout for local testing and any subsequent authorized release; no cleanup or
deletion is requested.

## 12.0 Production publication — 2026-11-30

Jay explicitly authorized production deployment after implementation verification.
Accepted application source: `19eed74` on dev. Production main was fast-forwarded
from `0d4c87b` to that source without force or unrelated source changes. GitHub
Pages reported a successful build for that commit. Live schema helpers,
allocation resolver, Virtual management UI, and agent catalog were fetched and
their SHA-256 hashes matched the tested checkout.

Before publishing the app, the Firebase CLI compiled and released the matching
schema-47 Firestore rules to `ftrack-f7c0b`. No financial documents, source
statements, users, or existing authentication permissions were edited. This
closeout updates documentation only; application code remains the tested build.
Production entry: https://bicyclejeanre.github.io/ftrack/pages/ftrack.html.
Old tabs should be hard-refreshed before cloud sync or testing the new controls.

The primary checkout and dev branch remain available for user testing/fixes;
no user files or worktrees were removed. The unrelated spreadsheet remains
untracked. No separate version tag was requested or created for this publication.

### Production correction: zero-value rules

After explicit user authorization, source `03c3618` was promoted from dev to
main on 2026-11-30. GitHub Pages completed its build, and live hashes for the
validator, schema normalizer, and review modal matched the tested source.
Zero-value transaction rules now validate and upgrade unchanged. Missing,
malformed, nonfinite, and negative amounts remain errors; invalid-value review
controls retain original records and do not bypass validation. Verification:
257 unit tests and 15 focused browser tests passed, with build smoke and all
workflow QC passing. The Firebase emulator test remains skipped without Java.
No schema version, Firestore rules, or financial records were changed by this
publication. Main and dev remain available for user testing; no worktree or
user file was removed.
