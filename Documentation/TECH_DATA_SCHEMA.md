# Data Schema

## 1.0 Purpose

This document formally defines the data structures used in FTrack. All application code, QC tests, and user data must conform to these structures. This is the **authoritative reference** for field names, types, and relationships.

## 1.1 Root Data Object

FTrack persists a single root object. Export and import operations read and write this object as-is.

### 1.1.1 Structure

```typescript
type AppData = {
  schemaVersion: number,
  scenarios: Scenario[],
  uiState: UiState,
  migrationReport?: MigrationReport | null,
  syncMetadata?: { version: 1, fields: Record<string, { at: number, writer: string }> }
}

type UiState = {
  lastWorkflowId: string,                 // Persist last selected workflow across reload/import (defaults to "general")
  lastScenarioId: number | null,           // Persist last selected scenario across reload/import
  lastScenarioVersion: number | null,      // Redundant safety for versioned scenarios
  viewPeriodTypeIds: {                     // Period views are per-card, not derived from projections
    transactions: number,                  // Period ID (1=Day|2=Week|3=Month|4=Quarter|5=Year)
    planActuals: number,                   // Period ID for the Plan & Actuals period view
    projections: number                    // Period ID (1=Day|2=Week|3=Month|4=Quarter|5=Year)
  }
}
```

1.1.2 Schema Versioning

- `schemaVersion` is incremented for breaking storage changes.
- The scenario-timeframe workflow uses `schemaVersion = 45`.
- Account-independent statements and account-pair mappings use `schemaVersion = 46`.
- Standard/Virtual behavior and period allocation configuration use
  `schemaVersion = 47`. Schema 46 upgrades default existing accounts to Standard
  without inferring Virtual accounts or changing transactions/statement sources.
- Data Check normalizes the retired `budget` workflow preference to `general`.
  Legacy budget rows still migrate into occurrences and ambiguous source links
  remain available in the recovery-review queue.
- Scenario working notes use `schemaVersion = 48`. Schema 47 upgrades initialize
  `notes: []` without rewriting financial records. Older clients reject schema 48
  instead of silently dropping the notes on their next save.
- Open/partial actual payments use `schemaVersion = 49`. Older actuals without
  completion metadata stay completed; migration never infers an unpaid remainder
  merely because the actual differs from the plan.
- Migration reports are stored at the app-data root so automatic and
  imported migrations remain inspectable and recoverable.
- Field-level synchronization uses `schemaVersion = 50`. `syncMetadata.fields`
  maps JSON-encoded stable record/field paths to millisecond logical timestamps
  and writer IDs. Deleted paths retain their timestamps (tombstones). Existing
  records and IDs are preserved on upgrade; historical field timestamps are not
  invented. New numeric IDs are collision-resistant safe integers, not sequences.
  UI navigation is device-local and is not a financial edit. Keep metadata in
  exports and cloud snapshots; older clients must not strip it while saving.

### Scenario working notes (schema 48)

Each scenario stores `notes: ScenarioNote[]` (default empty).

```typescript
type ScenarioNote = {
  id: string;                           // stable UUID, unique within a scenario
  text: string;                         // 1–10000 characters, plain text
  createdAt: string; updatedAt: string;  // ISO timestamps
  target: null | {
    kind: 'scenario' | 'account' | 'rule' | 'occurrence' | 'workshop-variable';
    id: string | null;                  // stable entity ID; null for scenario
    field: string | null;               // optional field name, not evaluated
    variantId?: string;                 // only for what-if occurrence notes
  };
};
```

Occurrence links use canonical occurrence keys, not row positions. Missing
targets do not invalidate or delete notes. New links must point to an existing
item; old orphan links may be edited, detached or deleted. Notes are metadata,
not financial postings, reminder alerts, or solver inputs. No auto-resolution
or hidden notes deletion runs during validation/migration.

Workshop flow annotations use a scenario field target of
`planning.businessModel.flows.flow_<id>.<field>`. Saved flows may carry an `id`
used only for annotation identity; it does not affect calculations. Legacy flows
receive an ID in the editor draft and retain it on Save setup. New/unsaved
variable and flow annotations require saving setup first, rather than silently
saving the user's working assumptions. Missing flow identities retain their
notes with the unavailable-link marker.

1.1.3 Period Views Are Not Projections

- UI period grouping for transactions and Plan & Actuals is a view concern.
- Projections period type is an engine concern.
- These must be stored independently (see `UiState.viewPeriodTypeIds`).

### 1.1.4 MigrationReport

```typescript
type MigrationReport = {
  fromSchemaVersion: number | null,
  toSchemaVersion: 47,
  migratedAt: string,
  reviewedRuleCorrections?: Array<{
    scenarioId: number,
    ruleId: number,
    action: 'set-amount' | 'remove-unused',
    reviewedAt: string,
    originalRule: object,
    replacementAmount: number | null
  }>,
  summary: {
    scenarioCount: number,
    rulesRetained: number,
    legacyBudgetRows: number,
    occurrencesCreated: number,
    actualTransactionsConverted: number,
    projectionRowsCleared: number,
    warningCount: number,
    recoveryRecordCount: number
  },
  scenarios: Array<{
    scenarioId: number | null,
    scenarioIndex: number,
    summary: object,
    issues: Array<{
      severity: "warning",
      code: string,
      message: string,
      sourceCollection: "transactions" | "budgets",
      sourceIndex: number,
      sourceId: number | string | null,
      action: string,
      recoveryRecord?: object
    }>
  }>
}
```

The report is part of app data so startup migration and file import have the
same durable recovery contract. Invalid rows that cannot become valid
occurrences, duplicate losers, ambiguous links, and orphaned source records are
never silently discarded; their raw source record is retained in the relevant
issue as `recoveryRecord`.

### 1.1.5 In-App Upgrade Preflight

Uploaded JSON and the raw `ftrack:data` browser-storage value use the same
read-only preflight before import:

1. Parse the selected JSON source.
2. Reject non-object data, a missing `scenarios` array, malformed JSON, and
   future schema versions.
3. Migrate older schemas or sanitize schema 45 data in memory.
4. Validate the exact prepared object with the application validation service.
5. When validation fails, compute an optional safe-repair proposal from a copy.
   Repairs include lossless numeric-string normalization in supported financial
   paths and deterministic reconstruction of required legacy metadata. Missing
   currency is filled only when surrounding app data has one unique valid
   currency; empty transaction descriptions are derived from referenced account
   names; and missing Yearly month/day fields are derived from the saved start
   date. Financial amounts are never invented, conflicting currencies are not
   selected, lookup objects are preserved, and `migrationReport` recovery
   records are excluded from traversal.
6. On request, validate the repaired copy and use it only if the user previews
   and explicitly applies it.
7. Deep-compare source and prepared data, classifying each path as added,
   changed, or removed and attaching a human-readable reason.
8. Return the prepared data and a downloadable report containing source and
   target schema versions, counts, full changes, migration warnings, recovery
   flags, validation results, and applied safe-repair actions.

The preflight service does not write storage. The review modal enables apply
only when validation passes. Startup intercepts legacy browser data before the
normal data-store read so the original value remains intact until approval.
Historical migration warnings remain visible separately from active validation
issues and never block apply by themselves.

Converted-to-manual recovery records support explicit review decisions. A user
may confirm the occurrence as manual, remove it, or link it to a selected
recurring rule and scheduled date. Links are accepted only when the selected
rule generates the date and the linked occurrence key is collision-free.
Applied issues are removed from the active migration issue list and an immutable
summary is appended to `migrationReport.resolutionHistory`. The report summary
tracks `resolvedRecoveryRecordCount`; unresolved issues remain unchanged.
Decisions that link or remove occurrences mark projections stale.

When current data validates, the preflight can prepare deterministic recovery
of `ambiguous-recurring-occurrence` records. A migrated manual occurrence is
relinked only when its recovery record identifies exactly one current rule, its
scheduled date is generated by that rule, its manual identity is unique, and the
linked key is collision-free. Resolved notes are removed; unresolved notes and
recovery records remain in `migrationReport`. The downloadable report embeds the
original report as `resolvedMigrationReport` and lists every applied relink.

---

## 2.0 Scenario

A scenario is a named version of user content containing accounts, transaction
rules, and dated transaction occurrences. UI workflows are NOT stored on
scenarios.

### 2.1 Structure

```typescript
{
  id: number,
  version: number,                          // Starts at 1; increments on duplication
  name: string,
  description: string | null,
  lineage?: ScenarioLineage | null,
  accounts: Account[],
  accountGroups?: AccountGroup[],
  transactions?: Transaction[],
  transactionOccurrences: TransactionOccurrence[],
  baselinePeriods: BaselinePeriod[],
  virtualBudgetAllocations: VirtualBudgetAllocation[],
  reviewReminders: BudgetReviewReminder[],
  statementImports?: StatementImport[],      // Original CSV evidence and source-row reconciliation decisions
  statementMappings?: StatementMapping[],    // User-reviewed matching rules, separate from immutable sources
  projection?: ProjectionBundle | null,      // Projection config + last generated output
  planning?: ScenarioPlanning | null         // Planning windows for goal tooling (Generate Plan / Solver)
}
```

### 2.2 Fields

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `id` | number | Yes | Unique within profile |
| `version` | number | Yes | Starts at 1; increments on duplication |
| `name` | string | Yes | Display name |
| `description` | string \| null | No | Free-form user notes |
| `lineage` | ScenarioLineage \| null | No | Tracks duplication source and ancestor IDs |
| `accounts` | Account[] | Yes | Must have at least 1 account |
| `accountGroups` | AccountGroup[] | No | Optional non-postable hierarchy for rollups/group filtering |
| `transactions` | Transaction[] | No | Can be empty |
| `transactionOccurrences` | TransactionOccurrence[] | Yes | Stored overrides, actuals, skips, manual items, and frozen baselines |
| `baselinePeriods` | BaselinePeriod[] | Yes | Periods whose occurrence baselines have been frozen |
| `reviewReminders` | BudgetReviewReminder[] | Yes | Scenario-level notes shown across dashboard workflows until completed |
| `timeframe` | ScenarioTimeframe | Yes | Shared Start, End, and Period Type for the scenario planning horizon |
| `projection` | ProjectionBundle \| null | No | Stored projection config and last generated results |
| `planning` | ScenarioPlanning \| null | No | Optional narrower planning windows used by goal tooling |

### 2.3 ScenarioLineage

Scenario lineage is a lightweight history for duplication only. No merge semantics are defined.

```typescript
type ScenarioLineage = {
  duplicatedFromScenarioId: number | null,
  ancestorScenarioIds: number[]             // Ordered oldest → newest
}
```

### 2.3.1 BudgetReviewReminder

`statementImports` is an optional scenario array. Each import stores `id`
(UUID), `fileName`, `rawCsv` (original decoded text), `headers`, `rows`
(all source strings in original order), `sha256`, `importedAt`, and
`decisions` keyed by zero-based source-row index. Statements have no FTrack
account binding. Schema 45's accountId is retained as `legacyAccountId` metadata.
Source rows must reproduce the raw CSV exactly. Normalization, export/import and
cloud snapshots preserve the original source and historical decisions.

New decisions record action (match, create, createPlan, ignore or line), occurrence
key, appliedAt, primaryAccountId, secondaryAccountId, the selected budget period
(id, type, inclusive startDate/endDate), and the independent transactionWindow
(same date-range shape), plus pre-change values where relevant. Source posting
dates are validated against transactionWindow, while targets are resolved within
the budget period. Older decisions without transactionWindow use period as their
source window. No schema-version change is required for this additive audit field.
Historical existing/link-only decisions remain valid. A createPlan decision records
createdTransactionId after atomically creating one future rule from the final line
total. Repeat patterns are user-selected and start after the selected budget period.
Historical decisions remain valid without new fields. A match can carry
updateFuture: true to update the next recurring segment. Source-row fingerprints
include bank identity, dates, description, signed amounts, balance and duplicate
multiplicity; they prevent repeated application across imports, including lines.

Reconciliation finds the FTrack account pair in either orientation within the
budget period, without imposing the statement's movement type on the budget.
Existing FTrack orientation/type is preserved. One compatible
target is selected, multiple require an explicit target, and none creates a
manual period occurrence. Same-pair rows append dated source-linked line items;
an existing non-itemized actual is preserved as an initial line. Actual totals
sum lines without changing planned amounts or recurring rules. Skipped, split
or frozen targets cannot receive lines. Source rows are never rewritten.

`statementMappings` is an optional global-per-scenario rule array with string
`id`, `primaryAccountId`, `secondaryAccountId`, `defaultAction` (line,
match, create, createPlan, future or ignore), `field` (description,
originalDescription, category or parentCategory), `pattern` (1–500 characters),
`comparison` (exact or contains), and `direction` (in or out). Non-ignored
rules require two existing distinct accounts. Rules supply the budget account
pair and action, never automatic approval. Conflicts include differing pairs or
actions. Row overrides do not change saved rules until explicitly saved.

Optional amount-suggestion fields are `amountMatchingEnabled` (boolean, default
false), `amountVariancePercent` (finite 0–100, default 0), and
`amountVarianceDirection` (up/down/both, default both). Bounds are inclusive and
relative to the absolute planned amount. A zero plan only matches zero while
enabled. Amount settings filter target suggestions, never description-to-account
mapping or explicit manual choices. No eligible amount does not imply no account
pair exists. Conflicting enabled tolerance settings require review. Decisions may
retain an `amountMatching` settings snapshot and `amountToleranceOverridden`.

On statement reconciliation, a planned occurrence's original `lineItems` are
retained in optional `plannedLineItems`; only incoming/previously recorded actual
lines contribute to the actual total. This retained breakdown is normalized,
validated, queried and cloud/export preserved separately. Restoring an actual to
planned without explicit replacement lines restores its original planned lines.
These are additive schema-46 fields; existing historical totals are not rewritten.

Schema 46 migrates old mapping accountId to primaryAccountId and legacy action
hints to defaultAction (missing hints default to line). Original scope/action
metadata is retained as legacyStatementAccountId/legacyAction. Matching remains
case-insensitive; description fields normalize bank-reference suffixes, long
numbers, dates and common payment prefixes. Category fields do not normalize
these tokens. Empty normalized patterns never match. Rules are explicitly
created/edited; no proposal-generation feature exists. All mutations are
validated, and bulk operations apply atomically.

Budget review reminders are durable scenario data. They are included in JSON
exports and cloud snapshots and remain visible in the shared dashboard shell
until the user marks them done.

```typescript
type BudgetReviewReminder = {
  id: number,
  note: string,                         // 1–1000 characters
  reviewDate: string | null,            // Optional YYYY-MM-DD date
  createdAt: string | null,             // ISO datetime
  updatedAt: string | null              // ISO datetime
}
```

### 2.3.2 AccountGroup

Account groups are non-postable containers used for rollups and filtering.

```typescript
type AccountGroup = {
  id: number,
  name: string,
  parentGroupId?: number | null,
  accountIds?: number[],
  sortOrder?: number
}
```

### 2.4 ProjectionBundle

The shared planning horizon is stored at `scenario.timeframe`. Projection
configuration mirrors those three horizon fields for compatibility and adds
projection-only date-policy settings.

```typescript
type ScenarioTimeframe = {
  startDate: string,
  endDate: string,
  periodTypeId: number
}
```

```typescript
type ProjectionBundle = {
  config: ProjectionConfig,
  rows: ProjectionPoint[],
  generatedAt: string | null,               // ISO datetime string
  stale: boolean,
  staleAt: string | null,
  staleReason: string | null
}

type ProjectionConfig = {
  startDate: string,
  endDate: string,
  periodTypeId: number,                    // Period ID (1=Day|2=Week|3=Month|4=Quarter|5=Year)
  asOfDate?: string,                       // Optional overdue-commitment date (YYYY-MM-DD)
  openCommitmentStartDate?: string         // Optional history boundary (YYYY-MM-DD)
}
```

2.4.1 Projection Source Semantics

- Projection calculation always uses `resolveScenarioOccurrences()`.
- `transactions` supply recurring and one-time rules.
- `transactionOccurrences` supply dated overrides, actuals, skips, frozen
  baselines, and manual occurrences.
- Actuals replace their matching planned occurrence and use the actual amount/date.
- Skipped occurrences are excluded.
- Manual occurrences are included.
- There is one resolved-plan projection source. `projection.config.source` is
  not valid in schemaVersion 46.
- When `asOfDate` is supplied, unresolved items before that date are flagged overdue and forecast at the as-of date.
- `openCommitmentStartDate` can explicitly widen rule expansion before the projection start so older unresolved commitments are carried into the current window.

---

## 2.4.2 Projection Freshness

- Any rule, occurrence, account, or projection-policy edit sets `stale = true`,
  records `staleAt`, and records a machine-readable `staleReason`.
- Successful projection generation replaces `rows`, records `generatedAt`, and
  clears `stale`, `staleAt`, and `staleReason`.
- Schema migration clears legacy rows because their provenance cannot be
  guaranteed, sets `generatedAt = null`, and marks the projection stale with
  reason `schema-migration`.
- Stored stale rows must never be presented as current results.

## 2.4.3 BaselinePeriod

```typescript
type BaselinePeriod = {
  periodTypeId: 1 | 2 | 3 | 4 | 5,
  startDate: string,
  endDate: string,
  frozenAt: string
}
```

Each unique period may be frozen once. The metadata records the period boundary
and freeze time; frozen monetary values live on the corresponding transaction
occurrences as `baselineAmount`.

## 2.5 ScenarioPlanning

Goal tooling uses explicit planning windows that can be narrower than the
scenario timeframe.

2.5.1 Rules

- Planning windows default to `scenario.timeframe` when missing.
- Goal Workshop Simple mode uses `scenario.planning.generatePlan` as the planning horizon.
- Goal Workshop Advanced mode uses `scenario.planning.advancedGoalSolver` as the solver horizon.
- `scenario.planning.goalWorkshopMode` stores the active mode (`'simple'` or `'advanced'`); defaults to auto-detect if absent.
- Projections always use `scenario.projection.config` (planning windows do not change engine behavior).

```typescript
type ScenarioPlanning = {
  generatePlan: PlanningWindow,
  advancedGoalSolver: PlanningWindow,
  goalWorkshopMode?: 'simple' | 'advanced',
  periodVariants?: PeriodVariant[]
}

type PlanningWindow = {
  startDate: string,
  endDate: string
}

type PeriodVariant = {
  id: string,
  name: string,
  periodType: 'Day' | 'Week' | 'Month' | 'Quarter' | 'Year',
  periodId: string,
  startDate: string,
  endDate: string,
  createdAt: string | null,
  updatedAt: string | null,
  occurrences: TransactionOccurrence[]
}
```

Period variants are isolated, period-scoped what-if snapshots. Their occurrence
copies may be edited, skipped, added, duplicated, or deleted without mutating
`scenario.transactions`, `scenario.transactionOccurrences`, baseline history,
or projection freshness. Copied actual occurrences are immutable comparison
history. Snapshot selection is a UI preference keyed by scenario and period.

### 2.5.2 AdvancedGoalSettings

```typescript
type AdvancedGoalSettings = {
  strategy?: 'balanced' | 'priority-cascade' | 'snowball' | 'avalanche',
  allocationStrategy?: 'parallel' | 'cascade',
  payoffOrder?: 'priority' | 'snowball' | 'avalanche',
  goals: AdvancedGoal[],
  constraints: AdvancedGoalConstraints
}
```

- `strategy` is the canonical four-option user choice: `balanced`,
  `priority-cascade`, `snowball`, or `avalanche`.
- Missing `strategy` is derived from the legacy `allocationStrategy` and
  `payoffOrder` fields for compatibility. Newly saved settings retain those
  legacy fields as a compatible representation of the selected strategy.
- `balanced` creates steady monthly allocations.
- The three other strategies create month-by-month cascade allocations and may generate
  multiple dated transaction-rule phases for a single goal.
- Debt Snowball orders extra capacity by smallest remaining debt; Debt
  Avalanche orders it by highest account percentage rate. Priority and deadline
  are tie-breakers. Contractual minimums are reserved before either order.
- Solver-generated rules are tagged with `adv-goal-generated`, the goal type,
  the stable goal ID, and (for cascade results) the phase number.
- `AdvancedGoal.minimumMonthlyAmount` is an optional non-negative contractual
  minimum. It is ignored for `maintain_floor` goals.
- Re-solving excludes prior `adv-goal-generated` rules from the baseline but
  retains actual occurrence snapshots linked to those rules.

---

### 2.9 Virtual budget allocations (schema 47)

```typescript
type VirtualBudgetAllocation = {
  id: string,
  virtualAccountId: number,
  fundingAccountId: number,
  fundingOccurrenceKey: string,
  startDate: string,                         // Inclusive reporting window, independent of statement dates
  endDate: string,
  mode: 'fixed' | 'calculated',
  allowance?: number,                       // Required nonnegative finite amount in fixed mode
  baselineAmount?: number | null,           // Captured value, not overwritten by allowance edits
  closed: boolean,                          // Deliberate close/reopen; recording spending does not close
  detailOccurrenceKeys: string[],           // Explicit canonical source identities, no inferred name/group match
  repairHistory?: { at: string, previous: object }[]
}
```

The funding occurrence remains an ordinary two-account Money Out transaction
from the funding account to the Virtual account. Allocation metadata adds a
relationship, not another posting or a third money-movement account. Direct
detail occurrences use the Virtual account as primary and a Standard account
as secondary. Virtual children use their own allocation, not a duplicate direct
detail link. Nested allocations share the same reporting window and form an
acyclic single-parent tree. Multiple children per parent are supported.

Overlapping allocations for the same Virtual account, invalid source keys,
currency mismatches, and windows before conversion are validation failures.
Normalization retains invalid allocation configuration for checker review rather
than silently discarding it. Missing configuration normalizes to an empty array.
Normal account updates cannot change an existing account's behavior; the
dedicated conversion command records the effective date without rewriting
transactions, captured baselines, or actuals.

Period variants may capture their own optional `virtualBudgetAllocations` array.
Missing arrays on older snapshots fall back to the live allocation definitions;
new snapshots clone applicable configuration. Snapshot allowance commands never
modify live settings. Both live and snapshot configurations are validated by
Data Check, and advanced draft repair can stage corrected snapshot arrays.

## 3.0 Account

Standard accounts retain transaction-based financial behavior. Virtual accounts
represent explicitly linked internal budgets; accounting type and user groups
remain independent of behavior. The canonical occurrence query decorates
funding occurrences with derived amounts, a read-only `virtualBudget` summary,
signed `virtualActualAmount`, `remainingCommitmentAmount`, and non-additive
provenance flags. These are resolved values, never copied parent actual records.
Partial fulfillment is a display state, not another stored occurrence status.
Projections post to Standard accounts only after each effective conversion date;
Virtual projection rows have zero financial balance and `isCashBalance: false`.

### 3.1 Structure

```typescript
{
  id: number,
  name: string,
  type: number,                              // Account type ID (1=Asset, 2=Liability, 3=Equity, 4=Income, 5=Expense)
  currency: number,                          // Currency ID (1=ZAR, 2=USD, 3=EUR, 4=GBP)
  startingBalance: number,
  openDate: string,
  behavior: 'standard' | 'virtual',            // Missing legacy behavior normalizes to Standard
  behaviorEffectiveDate?: string,             // YYYY-MM-DD conversion cutover; prior dates remain Standard
  periodicChange?: PeriodicChange | null,
  periodicChangeSchedule?: PeriodicChangeScheduleEntry[] | null,
  interestAccountId?: number | null,
  interestPostingDirection?: string | null,
  goalAmount?: number | null,
  goalDate?: string | null,
  tags?: string[]                            // User-defined tags for categorization
}
```

### 3.2 Fields

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `id` | number | Yes | Unique within scenario |
| `name` | string | Yes | Display name (e.g., "Checking Account") |
| `type` | number | Yes | Account type ID: 1=Asset, 2=Liability, 3=Equity, 4=Income, 5=Expense |
| `currency` | number | Yes | Currency ID (1=ZAR, 2=USD, 3=EUR, 4=GBP) |
| `startingBalance` | number | Yes | Opening balance in currency units |
| `openDate` | string | Yes | Date account opened |
| `periodicChange` | PeriodicChange \| null | No | Growth/decay applied to account balance (interest, inflation) |
| `periodicChangeSchedule` | PeriodicChangeScheduleEntry[] \| null | No | Optional date-bounded overrides for `periodicChange` (variable rates) |
| `interestAccountId` | number \| null | No | Optional target account for derived periodic-change interest postings in projections |
| `interestPostingDirection` | string \| null | No | Optional posting direction override (`income`/`expense`/`auto`) for derived interest postings |
| `goalAmount` | number \| null | No | Target balance (for goal-based scenarios) |
| `goalDate` | string \| null | No | Date when goal should be reached |
| `tags` | string[] | No | User-defined tags for categorization and filtering |

### 3.3 Periodic Change Schedule

`periodicChangeSchedule` is an optional array of date-bounded overrides for an account's `periodicChange`.

3.3.1 Rules

- Entries are evaluated by date; at most one entry may apply to any given date (no overlaps).
- If no schedule entry applies on a date, the engine falls back to the account's `periodicChange`.
- If an entry has `endDate = null`, it is open-ended and should typically be the last entry.

3.3.2 Structure

```typescript
type PeriodicChangeScheduleEntry = {
  startDate: string,
  endDate: string | null,
  periodicChange: PeriodicChange | null
}
```

3.3.3 Example

```json
{
  "id": 12,
  "name": "Mortgage",
  "startingBalance": -250000,
  "periodicChange": { "value": 7.5, "changeMode": 1, "changeType": 2 },
  "periodicChangeSchedule": [
    {
      "startDate": "2026-06-01",
      "endDate": "2026-12-31",
      "periodicChange": { "value": 8.25, "changeMode": 1, "changeType": 2 }
    },
    {
      "startDate": "2027-01-01",
      "endDate": null,
      "periodicChange": { "value": 7.9, "changeMode": 1, "changeType": 2 }
    }
  ]
}
```

---

## 4.0 Transaction Rule

A transaction rule defines planned one-time or recurring money movement. Actual
state never lives on a rule.

### 4.1 Structure

```typescript
{
  id: number,
  seriesRootId?: number | null,
  supersedesTransactionId?: number | null,
  promotedFromOccurrenceKey?: string | null,
  primaryAccountId: number,                 // Source/destination account
  secondaryAccountId: number | null,        // Counterparty account
  transactionTypeId: number,                // Type ID: 1=Income, 2=Expense
  amount: number,
  description: string,
  recurrence: Recurrence,
  periodicChange: PeriodicChange | null,
  transactionGroupId?: string | number | null,
  transactionGroupRole?: string | null,
  transactionGroupAccountGroupId?: number | null,
  effectiveDate: string | null,
  activeFrom?: string | null,
  activeTo?: string | null,
  capitalAmount?: number | null,
  interestAmount?: number | null,
  tags: string[],
  createdAt?: string | null,
  updatedAt?: string | null
}
```

### 4.2 Fields

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `id` | number | Yes | Unique within scenario |
| `seriesRootId` | number \| null | No | Root rule ID shared by revision segments |
| `supersedesTransactionId` | number \| null | No | Previous rule segment replaced by this one |
| `promotedFromOccurrenceKey` | string \| null | No | Manual occurrence that created this future rule |
| `primaryAccountId` | number | Yes | ID of source or destination account (depends on transaction type) |
| `secondaryAccountId` | number \| null | No | Optional counterparty account |
| `transactionTypeId` | number | Yes | Type classification (see 4.3) |
| `amount` | number | Yes | Finite nonnegative transaction amount; zero is valid, direction determined by type |
| `description` | string | Yes | Display name (e.g., "Monthly Rent", "Paycheck") |
| `recurrence` | Recurrence | Yes | When/how often transaction occurs (see section 5.0) |
| `periodicChange` | PeriodicChange \| null | No | Growth adjustment to transaction amount over time |
| `transactionGroupId` | string \| number \| null | No | Optional compound/split grouping identifier shared by component transactions |
| `transactionGroupRole` | string \| null | No | Optional component role (for example `principal`, `interest`, `fee`) |
| `transactionGroupAccountGroupId` | number \| null | No | Optional account-group link for a split component |
| `effectiveDate` | string \| null | No | One-time date or compatibility anchor for the rule |
| `activeFrom` | string \| null | No | Inclusive rule-segment boundary |
| `activeTo` | string \| null | No | Inclusive rule-segment boundary |
| `capitalAmount` | number \| null | No | Optional capital split metadata |
| `interestAmount` | number \| null | No | Optional interest split metadata |
| `tags` | string[] | No | User-defined categories |

4.2.1 Rule Revisions

- “This and future” creates a new rule segment, links it with
  `seriesRootId`/`supersedesTransactionId`, and closes the previous segment.
- Promoting a manual occurrence to repeat going forward records its key in
  `promotedFromOccurrenceKey`.
- SchemaVersion 44 rules do not contain `status`, `actualAmount`, or
  `actualDate`; legacy actual transactions migrate to
  `transactionOccurrences`.

### 4.3 Transaction Types

| ID | Name | Meaning |
|----|------|---------|
| 1 | Income | Money flowing in |
| 2 | Expense | Money flowing out |

---

### 4.4 Variable Interest Rates

FTrack supports variable interest rates on accounts by using `Account.periodicChangeSchedule` (see 3.3). Transactions remain the correct model for payments, fees, and other cashflow events.


## 4.5 TransactionOccurrence

A transaction occurrence is persisted only when dated state must survive rule
expansion: an override, actual, skip, manual entry, or frozen baseline. Generated
future occurrences remain derivable from transaction rules.

Ending a recurring series removes its unresolved future plans. Any future
stored actual, skipped, or baseline evidence is converted to a source-less
manual occurrence with the stable `occurrence:<id>` key, preserving comparison
and audit history without keeping the recurrence alive.

### 4.5.1 Structure

```typescript
type TransactionOccurrence = {
  id: number,
  sourceTransactionId: number | null,
  occurrenceKey: string,
  scheduledDate: string,
  plannedDate: string | null,
  actualDate: string | null,
  baselineAmount: number | null,
  baselinePrimaryAccountId: number | null,
  baselineSecondaryAccountId: number | null,
  baselineTransactionTypeId: 1 | 2 | null,
  baselineSnapshotVersion: 1 | null,
  plannedAmount: number | null,
  actualAmount: number | null,
  paymentComplete?: boolean,             // actual only; absent/true = completed, false = keep remainder open
  status: "planned" | "actual" | "skipped",
  origin: "generated" | "manual" | "migrated",
  actualSnapshotVersion: 1 | null,
  isOverride: boolean | null,
  primaryAccountId: number | null,
  secondaryAccountId: number | null,
  transactionTypeId: 1 | 2 | null,
  description: string | null,
  tags: string[] | null,
  transactionGroupId?: string | number | null,
  transactionGroupRole?: string | null,
  transactionGroupAccountGroupId?: number | null,
  capitalAmount?: number | null,
  interestAmount?: number | null,
  recurrence?: Recurrence | null,
  recurrenceDescription?: string | null,
  periodicChange?: PeriodicChange | null,
  createdAt?: string | null,
  updatedAt?: string | null
}
```

### 4.5.2 Fields

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `id` | number | Yes | Unique within `transactionOccurrences` |
| `sourceTransactionId` | number \| null | No | If derived from a transaction, stores the source transaction ID |
| `occurrenceKey` | string | Yes | Stable source/date/role key, or `occurrence:<id>` for a manual row |
| `scheduledDate` | string | Yes | Immutable matching date |
| `plannedDate` | string \| null | No | Occurrence-only reschedule |
| `actualDate` | string \| null | Required for actual | Realized date |
| `baselineAmount` | number \| null | No | Frozen comparison value; null means derive until frozen |
| `baselinePrimaryAccountId` | number \| null | No | Frozen primary-account perspective for the baseline |
| `baselineSecondaryAccountId` | number \| null | No | Frozen secondary-account perspective for the baseline |
| `baselineTransactionTypeId` | number \| null | No | Frozen Money In/Money Out type for the baseline |
| `baselineSnapshotVersion` | 1 \| null | No | `1` means the baseline movement fields are authoritative snapshots |
| `plannedAmount` | number \| null | Required for manual plan | Current-plan override; null inherits the generated rule amount |
| `actualAmount` | number \| null | Required for actual | Realized amount |
| `status` | string | Yes | `planned`, `actual`, or `skipped` |
| `origin` | string | Yes | `generated`, `manual`, or `migrated` |
| `actualSnapshotVersion` | 1 \| null | No | `1` means the occurrence's ordinary movement/metadata fields are the authoritative actual snapshot |
| `isOverride` | boolean \| null | No | Explicitly records whether stored rule fields override generated values |
| `primaryAccountId` | number \| null | No | Account ID (nullable for partially-specified entries) |
| `secondaryAccountId` | number \| null | No | Counterparty account ID (nullable for partially-specified entries) |
| `transactionTypeId` | number \| null | No | Type classification (1=Income, 2=Expense) |
| `description` | string \| null | No | Null inherits from a linked rule |
| `recurrence` | Recurrence \| null | No | Preserved source metadata used by resolved views |
| `recurrenceDescription` | string \| null | No | Human-readable repeat metadata |
| `periodicChange` | PeriodicChange \| null | No | Preserved source escalation metadata |
| `transactionGroupId` | string \| number \| null | No | Optional compound/split grouping identifier inherited from source transaction |
| `transactionGroupRole` | string \| null | No | Optional component role inherited from source transaction |
| `transactionGroupAccountGroupId` | number \| null | No | Optional account-group link for a split component |
| `capitalAmount` | number \| null | No | Optional capital component |
| `interestAmount` | number \| null | No | Optional interest component |
| `tags` | string[] \| null | No | Null inherits from a linked rule |

### 4.5.3 Status And Locking

- `status = "actual"` indicates the occurrence is complete and locked.
- `status = "skipped"` preserves the occurrence for history but excludes it from forecasts.
- `actualAmount` and `actualDate` are required for an actual and null otherwise.
- A linked actual uses the stable scheduled occurrence key, so changing the actual date does not create a second planned movement.
- When `actualSnapshotVersion = 1`, the occurrence's `primaryAccountId`,
  `secondaryAccountId`, `transactionTypeId`, `description`, `tags`, grouping,
  split, recurrence, and periodic-change fields are frozen actual metadata.
  The resolver must not fall through to later rule values.
- When `baselineSnapshotVersion = 1`, baseline comparisons use the stored
  baseline account IDs and transaction type. Later changes to rule direction or
  accounts affect Current plan without rewriting the frozen baseline
  perspective.


---

## 5.0 Recurrence

Defines when and how often a transaction occurs.

### 5.1 Structure

```typescript
{
  recurrenceType: number,                   // Recurrence type ID (1=OneTime, 2=Daily, 3=Weekly, 4=MonthDay, 5=MonthWeek, 6=Quarterly, 7=Yearly, 8=Custom)
  startDate: string,
  endDate: string | null,
  interval: number | null,
  dayOfWeek: number | null,                 // 0=Sunday...6=Saturday
  dayOfMonth: number | null,                // 1-31 or -1 for last day
  weekOfMonth: number | null,               // Week ID (1=1st, 2=2nd, 3=3rd, 4=4th, 5=Last)
  dayOfWeekInMonth: number | null,          // Day ID (1=Monday, 2=Tuesday, ..., 7=Sunday)
  dayOfQuarter: number | null,              // 1-92
  month: number | null,                    // Month ID (1=January...12=December)
  dayOfYear: number | null,                 // 1-366
  customDates: string | null,               // Custom date list as string
  id: null                                  // Reserved for future use
}
```

### 5.2 Recurrence Types

From `assets/lookup-data.json` periodicChangeTypes:

| ID | Name |
|----|------|
| 1 | One Time |
| 2 | Daily |
| 3 | Weekly |
| 4 | Monthly - Day of Month |
| 5 | Monthly - Week of Month |
| 6 | Quarterly |
| 7 | Yearly |
| 8 | Custom Dates |

### 5.3 Field Usage by Recurrence Type

| Type | Required Fields | Optional Fields |
|------|-----------------|-----------------|
| One Time | startDate | - |
| Daily | startDate, interval | endDate |
| Weekly | startDate, dayOfWeek, interval | endDate |
| Monthly - Day of Month | startDate, dayOfMonth | endDate, interval |
| Monthly - Week of Month | startDate, weekOfMonth, dayOfWeekInMonth | endDate, interval |
| Quarterly | startDate, dayOfQuarter | endDate |
| Yearly | startDate, month, dayOfYear | endDate |
| Custom Dates | customDates | - |

---

## 6.0 Periodic Change

Defines automatic adjustments to transaction amounts or account balances over time.

### 6.1 Structure

```typescript
{
  value: number,                            // Percentage (if changeMode=1) or fixed amount (if changeMode=2)
  changeMode: number,                       // Type ID: 1=PercentageRate, 2=FixedAmount
  changeType: number,                       // Change type ID (1–7, required for percentage mode)
  period?: number,                          // Period ID for fixed amounts: 1=Daily, 2=Weekly, 3=Monthly, 4=Quarterly, 5=Yearly
  ratePeriod?: number,                      // Rate period ID: 1=Annual, 2=Monthly, 3=Quarterly, 4=Daily
  customCompounding?: {
    period: number,                         // Period ID (1=Annual, 2=Monthly, 3=Quarterly, 4=Daily)
    frequency: number                       // Compounding frequency per period
  },
  postingDayOfMonth?: number                // 1-31 for monthly percentage posting; 29-31 clamp to month-end
}
```

### 6.2 Fields

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `value` | number | Yes | Percentage (e.g., 5 for 5%) or absolute amount |
| `changeMode` | number | Yes | Change mode ID: 1=PercentageRate, 2=FixedAmount |
| `changeType` | number | Yes (for percentage) | Change type ID (1–7) |
| `period` | number | No (required if Fixed Amount) | Period ID (1–5): 1=Daily, 2=Weekly, 3=Monthly, 4=Quarterly, 5=Yearly |
| `ratePeriod` | number | No | Rate period ID: 1=Annual, 2=Monthly, 3=Quarterly, 4=Daily |
| `customCompounding` | Object | No (for Custom type only) | Period ID and compounding frequency |
| `postingDayOfMonth` | number | No | Percentage changes only. Post monthly interest on day 1–31 after same-day cash movements; shorter months clamp to month-end. If absent, the existing period-end accrual behavior applies. |

### 6.3 Change Types Reference

From `assets/lookup-data.json` periodicChangeTypes:

| ID | Name | Example |
|----|------|---------|
| 1 | Nominal Annual (No Compounding) | Simple interest at 6% annually |
| 2 | Nominal Annual, Compounded Monthly | 6% compounded monthly |
| 3 | Nominal Annual, Compounded Daily | 6% compounded daily |
| 4 | Nominal Annual, Compounded Quarterly | 6% compounded quarterly |
| 5 | Nominal Annual, Compounded Annually | 6% compounded annually |
| 6 | Nominal Annual, Continuous Compounding | Continuous compounding |
| 7 | Custom | Custom period + frequency |

### 6.4 Change Modes Reference

From `assets/lookup-data.json` changeModes:

| ID | Name | Value Field | Period Field |
|----|------|-------------|--------------|
| 1 | Percentage Rate | 6 (6%) | Not used |
| 2 | Fixed Amount | 100 (add $100) | Period ID (1=Daily, 2=Weekly, 3=Monthly, 4=Quarterly, 5=Yearly) |

### 6.5 Frequency/Period Reference

From `assets/lookup-data.json` frequencies:

| ID | Name |
|----|------|
| 1 | Daily |
| 2 | Weekly |
| 3 | Monthly |
| 4 | Quarterly |
| 5 | Yearly |

### 6.6 Usage Examples

**Percentage Rate (Annual Compound Monthly)**
```json
{
  "value": 6,
  "changeMode": 1,
  "changeType": 2
}
```

**Fixed Amount (Monthly)**
```json
{
  "value": 100,
  "changeMode": 2,
  "period": 3
}
```

**Custom Compounding**
```json
{
  "value": 6,
  "changeMode": 1,
  "changeType": 7,
  "customCompounding": {
    "period": 3,
    "frequency": 12
  }
}
```

---

## 7.0 LookupReference

All references to lookup values must be stored as numeric IDs only. Never store full objects or names.

### 7.1 Correct Format (ID Only)

```typescript
{
  changeMode: 1,              // ID only
  changeType: 2,              // ID only
  accountType: 1,             // ID only
  recurrenceType: 3,          // ID only
  period: 3                   // ID only
}
```

### 7.2 Incorrect Formats (NOT Allowed)

❌ Do NOT use objects:
```typescript
{
  changeMode: { "id": 1, "name": "Percentage Rate" }     // WRONG
}
```

❌ Do NOT use names:
```typescript
{
  changeMode: "Percentage Rate"                           // WRONG
}
```

### 7.3 Validation

All numeric IDs must reference valid entries in `assets/lookup-data.json`. Code validation should map IDs to display names for UI rendering.

---

## 8.0 Projection

System-generated forecast of account balances. NOT user-provided.

### 8.1 Structure

```typescript
type ProjectionPoint = {
  accountId: number,
  date: string,
  balance: number,
  income: number,
  expenses: number,
  netChange: number,
  interest?: number,
  capitalIn?: number,
  capitalOut?: number,
  interestIn?: number,
  interestOut?: number,
  period?: number                           // 1-based index within generated periods
}
```

---

## 9.0 Consistency Rules

### 9.1 Reference Integrity

- All `*Id` fields must reference valid entities in the same scenario
- `primaryAccountId` and `secondaryAccountId` must exist in `accounts[]`
- `transactionTypeId` must be 1–2
- A non-null `sourceTransactionId` must reference `transactions[]`.
- Linked keys use
  `tx:<sourceTransactionId>|date:<scheduledDate>|role:<role-or-none>`.
- Source-less keys use `occurrence:<id>`.

### 9.2 Date Ranges

- `scenario.projection.config.startDate` must be ≤ `scenario.projection.config.endDate`
- `openCommitmentStartDate`, when present, must be on or before the projection start.
- The resolver normally expands rules from the projection start. An explicit `openCommitmentStartDate` may widen expansion so unresolved earlier commitments can forecast at `asOfDate`.
- If `recurrence.startDate` is after the projection window end, the transaction generates no occurrences for that projection run.
- `recurrence.endDate` (if present) must be ≥ `recurrence.startDate`

### 9.3 Numeric Constraints

- `startingBalance` can be any number (positive, negative, or zero)
- `amount` in transactions must be positive (sign determined by transactionTypeId)
- `value` in periodicChange must be non-zero; negative values represent a
  decrease.

### 9.4 Enum Validation

- `type` in accounts must match a valid accountTypes entry
- `changeMode` must be 1 or 2
- `changeType` must be 1–7
- All lookup references must exist in `assets/lookup-data.json`

---

## 10.0 Comparison Table: Required vs Optional

| Entity | Field | Required | Can Be Null | Can Be Empty |
|--------|-------|----------|-------------|--------------|
| Scenario | id | ✓ | ✗ | ✗ |
| Scenario | accounts | ✓ | ✗ | ✗ |
| Scenario | transactions | ✓ | ✗ | ✓ |
| Scenario | transactionOccurrences | ✓ | ✗ | ✓ |
| Scenario | baselinePeriods | ✓ | ✗ | ✓ |
| Account | periodicChange | ✗ | ✓ | ✗ |
| Transaction | periodicChange | ✗ | ✓ | ✗ |
| TransactionOccurrence | actualAmount | Actual only | ✓ | ✗ |
| Recurrence | endDate | ✗ | ✓ | ✗ |
| PeriodicChange | customCompounding | ✗ | ✓ | ✗ |

---

## 11.0 Version History

| Date | Version | Changes |
|------|---------|----------|
| 2026-08-02 | 3.0 | Introduced schemaVersion 44 transaction occurrences, baseline-period metadata, durable migration reports, and projection stale/current provenance; removed stored budgets, budget windows, rule actual status, and projection source selection |
| 2026-08-02 | 2.1 | Added the schemaVersion 43 resolved-occurrence compatibility contract, stable occurrence identity, baseline/current/actual fields, generated-snapshot override intent, and persisted as-of/open-commitment projection settings; projection source is now compatibility-only |
| 2026-02-22 | 2.0 | Proposed workflow-based schema targeting `schemaVersion = 43`: scenarios simplified; added scenario `version` and `lineage`; projection config moved under `scenario.projection.config`; added `uiState` with workflow + per-card period view settings; added projection source semantics (`transactions` vs `budget`) |
| 2026-02-12 | 1.1 | All LookupReferences must be numeric IDs only (no objects, no names) |
| 2026-02-12 | 1.0 | Initial formal schema definition |
