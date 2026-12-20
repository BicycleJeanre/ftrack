// Atomic application commands for transaction occurrences and recurring series.

import * as DataStore from '../services/storage-service.js';
import { refreshVirtualBudgetLinks } from './virtual-budget-manager.js';
import { parseStatement, signedOccurrenceAmount } from '../../shared/statement-utils.js';
import { appliedStatementFingerprints } from '../services/statement-service.js';
import { validateStatementPeriod, inStatementPeriod, statementTargetCandidates, statementPairOccurrences, statementAccountPairMatches, normalizeAmountMatching } from '../../shared/statement-workflow-utils.js';
import { allocateNextId } from '../../shared/app-data-utils.js';
import { formatDateOnly, parseDateOnly } from '../../shared/date-utils.js';
import { generateRecurrenceDates } from '../../domain/calculations/recurrence-calculations.js';
import {
  createLinkedOccurrenceKey,
  resolveScenarioOccurrences
} from '../../domain/queries/resolve-scenario-occurrences.js';
import {
  dispatchPlanChanged,
  markProjectionStale
} from './projection-freshness.js';

const VALID_STATUSES = new Set(['planned', 'actual', 'skipped']);
const VALID_ORIGINS = new Set(['generated', 'manual', 'migrated']);
function completionValue(value) {
  if (typeof value !== 'boolean') throw new OccurrenceCommandError('invalid-payment-completion', 'Payment complete must be true or false.');
  return value;
}
const VALID_SPLIT_STRATEGIES = new Set(['auto_rate', 'top_down', 'manual']);
const VALID_INTEREST_SOURCES = new Set(['account_rate', 'custom_rate', 'manual', 'none']);
const OCCURRENCE_PLAN_FIELDS = new Set([
  'status',
  'plannedAmount',
  'plannedDate',
  'primaryAccountId',
  'secondaryAccountId',
  'transactionTypeId',
  'description',
  'lineItems',
  'tags',
  'transactionGroupId',
  'transactionGroupRole',
  'transactionGroupAccountGroupId',
  'capitalAmount',
  'interestAmount'
]);
const RULE_CHANGE_FIELDS = new Set([
  'amount',
  'plannedAmount',
  'plannedDate',
  'primaryAccountId',
  'secondaryAccountId',
  'transactionTypeId',
  'description',
  'lineItems',
  'tags',
  'periodicChange',
  'recurrence'
]);

export class OccurrenceCommandError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'OccurrenceCommandError';
    this.code = code;
    this.details = details;
  }
}

function hasOwn(value, field) {
  return Boolean(value && Object.prototype.hasOwnProperty.call(value, field));
}

function clonePlain(value) {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, clonePlain(child)])
  );
}

function snapshotOccurrenceMetadata(occurrence) {
  return {
    primaryAccountId: occurrence?.primaryAccountId ?? null,
    secondaryAccountId: occurrence?.secondaryAccountId ?? null,
    transactionTypeId: occurrence?.transactionTypeId ?? null,
    description: occurrence?.description ?? '',
    tags: Array.isArray(occurrence?.tags) ? [...occurrence.tags] : [],
    transactionGroupId: occurrence?.transactionGroupId ?? null,
    transactionGroupRole: occurrence?.transactionGroupRole ?? null,
    transactionGroupAccountGroupId:
      occurrence?.transactionGroupAccountGroupId ?? null,
    capitalAmount: occurrence?.capitalAmount ?? null,
    interestAmount: occurrence?.interestAmount ?? null,
    recurrence: clonePlain(occurrence?.recurrence ?? null),
    recurrenceDescription: occurrence?.recurrenceDescription ?? '',
    periodicChange: clonePlain(occurrence?.periodicChange ?? null),
    lineItems: clonePlain(occurrence?.lineItems ?? []),
    plannedLineItems: clonePlain(occurrence?.plannedLineItems ?? []),
    actualSnapshotVersion: 1
  };
}

function snapshotBaselineMetadata(occurrence) {
  return {
    baselinePrimaryAccountId: occurrence?.primaryAccountId ?? null,
    baselineSecondaryAccountId: occurrence?.secondaryAccountId ?? null,
    baselineTransactionTypeId: occurrence?.transactionTypeId ?? null,
    baselineSnapshotVersion: 1
  };
}

function statusName(value) {
  const raw = typeof value?.status === 'object' ? value.status?.name : value?.status;
  const normalized = String(raw || 'planned').trim().toLowerCase();
  return VALID_STATUSES.has(normalized) ? normalized : 'planned';
}

function normalizeRole(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeTransactionTypeId(value) {
  const typeId = Number(value || 2);
  if (typeId !== 1 && typeId !== 2) {
    throw new OccurrenceCommandError(
      'invalid-transaction-type',
      'transactionTypeId must be Money In (1) or Money Out (2).'
    );
  }
  return typeId;
}

function normalizeDate(value, field = 'date', { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined || value === '')) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new OccurrenceCommandError(
      'invalid-date',
      `${field} must be a valid YYYY-MM-DD date.`,
      { field, value }
    );
  }
  const parsed = parseDateOnly(value);
  if (!parsed || Number.isNaN(parsed.valueOf()) || formatDateOnly(parsed) !== value) {
    throw new OccurrenceCommandError(
      'invalid-date',
      `${field} must be a valid YYYY-MM-DD date.`,
      { field, value }
    );
  }
  return value;
}

function absoluteAmount(value, field, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined || value === '')) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new OccurrenceCommandError(
      'invalid-amount',
      `${field} must be a finite number.`,
      { field, value }
    );
  }
  return Math.abs(number);
}

function normalizeLineItems(rawItems, fallbackDate = null) {
  if (rawItems === null || rawItems === undefined) return [];
  if (!Array.isArray(rawItems)) {
    throw new OccurrenceCommandError(
      'invalid-line-items',
      'lineItems must be an array.'
    );
  }
  const seenIds = new Set();
  return rawItems.map((rawItem, index) => {
    if (!rawItem || typeof rawItem !== 'object') {
      throw new OccurrenceCommandError(
        'invalid-line-item',
        `lineItems[${index}] must be an object.`
      );
    }
    const id = String(rawItem.id || `line-${crypto.randomUUID()}`).trim();
    if (!id || seenIds.has(id)) {
      throw new OccurrenceCommandError(
        'invalid-line-item-id',
        `lineItems[${index}].id must be unique.`
      );
    }
    seenIds.add(id);
    const amount = absoluteAmount(rawItem.amount, `lineItems[${index}].amount`);
    if (amount <= 0) {
      throw new OccurrenceCommandError(
        'invalid-line-item-amount',
        `lineItems[${index}].amount must be greater than zero.`
      );
    }
    return {
      id,
      date: normalizeDate(
        rawItem.date || fallbackDate,
        `lineItems[${index}].date`,
        { nullable: true }
      ),
      description: String(rawItem.description || '').trim(),
      amount
    };
  });
}

function lineItemsTotal(lineItems = []) {
  return lineItems.reduce(
    (sum, item) => sum + Math.abs(Number(item?.amount || 0)),
    0
  );
}

function positiveId(value, field, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined || value === '')) return null;
  const id = Number(value);
  if (!Number.isFinite(id) || id <= 0) {
    throw new OccurrenceCommandError(
      'invalid-id',
      `${field} must be a positive numeric ID.`,
      { field, value }
    );
  }
  return id;
}

function addDays(dateKey, amount) {
  const date = parseDateOnly(normalizeDate(dateKey));
  date.setDate(date.getDate() + amount);
  return formatDateOnly(date);
}

function addYears(dateKey, amount) {
  const date = parseDateOnly(normalizeDate(dateKey));
  date.setFullYear(date.getFullYear() + amount);
  return formatDateOnly(date);
}

function defaultMonthPeriod(dateKey) {
  const date = parseDateOnly(normalizeDate(dateKey));
  return {
    periodTypeId: 3,
    startDate: formatDateOnly(new Date(date.getFullYear(), date.getMonth(), 1)),
    endDate: formatDateOnly(new Date(date.getFullYear(), date.getMonth() + 1, 0))
  };
}

function normalizePeriod(period, fallbackDate = null) {
  const source = period || (fallbackDate ? defaultMonthPeriod(fallbackDate) : null);
  if (!source) {
    throw new OccurrenceCommandError(
      'baseline-period-required',
      'A baseline period with startDate and endDate is required.'
    );
  }
  const startDate = normalizeDate(source.startDate, 'period.startDate');
  const endDate = normalizeDate(source.endDate, 'period.endDate');
  if (startDate > endDate) {
    throw new OccurrenceCommandError(
      'invalid-period',
      'period.startDate must be on or before period.endDate.'
    );
  }
  const periodTypeId = Number(source.periodTypeId ?? 3);
  if (
    !Number.isInteger(periodTypeId) ||
    periodTypeId < 1 ||
    periodTypeId > 5
  ) {
    throw new OccurrenceCommandError(
      'invalid-period',
      'period.periodTypeId must be an integer from 1 through 5.'
    );
  }
  return { periodTypeId, startDate, endDate };
}

function periodIdentity(period) {
  return `${period.periodTypeId}|${period.startDate}|${period.endDate}`;
}

function isDateInPeriod(dateKey, period) {
  return Boolean(dateKey && dateKey >= period.startDate && dateKey <= period.endDate);
}

function findScenarioOrThrow(data, scenarioId) {
  const scenario = (data?.scenarios || []).find(
    (candidate) => Number(candidate?.id) === Number(scenarioId)
  );
  if (!scenario) {
    throw new OccurrenceCommandError(
      'scenario-not-found',
      `Scenario ${scenarioId} not found.`,
      { scenarioId }
    );
  }
  if (!Array.isArray(scenario.transactions)) scenario.transactions = [];
  if (!Array.isArray(scenario.transactionOccurrences)) scenario.transactionOccurrences = [];
  if (!Array.isArray(scenario.baselinePeriods)) scenario.baselinePeriods = [];
  return scenario;
}

function parseLinkedOccurrenceKey(occurrenceKey) {
  const match = /^tx:([^|]+)\|date:(\d{4}-\d{2}-\d{2})\|role:(.*)$/.exec(
    String(occurrenceKey || '')
  );
  if (!match) return null;
  return {
    sourceTransactionId: Number(match[1]) || match[1],
    scheduledDate: match[2],
    transactionGroupRole: match[3] === 'none' ? null : match[3]
  };
}

function findStoredOccurrenceIndex(scenario, occurrenceKey) {
  const matches = [];
  scenario.transactionOccurrences.forEach((occurrence, index) => {
    if (String(occurrence?.occurrenceKey || '') === String(occurrenceKey || '')) {
      matches.push(index);
    }
  });
  if (matches.length > 1) {
    throw new OccurrenceCommandError(
      'occurrence-conflict',
      `Multiple stored occurrences use ${occurrenceKey}. Repair the duplicate before editing.`,
      { occurrenceKey, sourceOccurrenceIds: matches.map((index) => scenario.transactionOccurrences[index]?.id) }
    );
  }
  return matches[0] ?? -1;
}

function fallbackOccurrenceFromStored(scenario, storedOccurrence) {
  const source = (scenario.transactions || []).find(
    (transaction) =>
      Number(transaction?.id) === Number(storedOccurrence?.sourceTransactionId)
  ) || null;
  const plannedAmount = storedOccurrence?.plannedAmount === null ||
    storedOccurrence?.plannedAmount === undefined
    ? Math.abs(Number(source?.amount || 0))
    : Math.abs(Number(storedOccurrence.plannedAmount || 0));
  const status = statusName(storedOccurrence);
  const usesActualSnapshot =
    status === 'actual' &&
    Number(storedOccurrence?.actualSnapshotVersion) === 1;
  const storedOrSource = (field, fallback = null) => (
    usesActualSnapshot
      ? (storedOccurrence?.[field] ?? fallback)
      : (storedOccurrence?.[field] ?? source?.[field] ?? fallback)
  );
  const scheduledDate = storedOccurrence?.scheduledDate;
  return {
    id: storedOccurrence?.occurrenceKey,
    occurrenceKey: storedOccurrence?.occurrenceKey,
    sourceTransactionId: storedOccurrence?.sourceTransactionId ?? null,
    sourceOccurrenceId: storedOccurrence?.id ?? null,
    sourceOccurrenceIds: storedOccurrence?.id == null ? [] : [storedOccurrence.id],
    origin: storedOccurrence?.origin || (source ? 'generated' : 'manual'),
    primaryAccountId: storedOrSource('primaryAccountId'),
    secondaryAccountId: storedOrSource('secondaryAccountId'),
    transactionTypeId: storedOrSource('transactionTypeId'),
    transactionGroupId: storedOrSource('transactionGroupId'),
    transactionGroupRole: storedOrSource('transactionGroupRole'),
    transactionGroupAccountGroupId: storedOrSource('transactionGroupAccountGroupId'),
    capitalAmount: storedOrSource('capitalAmount'),
    interestAmount: storedOrSource('interestAmount'),
    description: storedOrSource('description', ''),
    tags: clonePlain(storedOrSource('tags', [])),
    recurrence: clonePlain(storedOrSource('recurrence')),
    recurrenceDescription: storedOrSource('recurrenceDescription', ''),
    periodicChange: clonePlain(storedOrSource('periodicChange')),
    lineItems: clonePlain(storedOrSource('lineItems', [])),
    scheduledDate,
    plannedDate: storedOccurrence?.plannedDate ?? null,
    actualDate: storedOccurrence?.actualDate ?? null,
    baselineAmount:
      storedOccurrence?.baselineAmount === null ||
      storedOccurrence?.baselineAmount === undefined
        ? plannedAmount
        : Math.abs(Number(storedOccurrence.baselineAmount || 0)),
    baselinePrimaryAccountId:
      Number(storedOccurrence?.baselineSnapshotVersion) === 1
        ? (storedOccurrence?.baselinePrimaryAccountId ?? null)
        : storedOrSource('primaryAccountId'),
    baselineSecondaryAccountId:
      Number(storedOccurrence?.baselineSnapshotVersion) === 1
        ? (storedOccurrence?.baselineSecondaryAccountId ?? null)
        : storedOrSource('secondaryAccountId'),
    baselineTransactionTypeId:
      Number(storedOccurrence?.baselineSnapshotVersion) === 1
        ? (storedOccurrence?.baselineTransactionTypeId ?? null)
        : storedOrSource('transactionTypeId'),
    baselineSnapshotVersion:
      Number(storedOccurrence?.baselineSnapshotVersion) === 1 ? 1 : null,
    actualSnapshotVersion:
      Number(storedOccurrence?.actualSnapshotVersion) === 1 ? 1 : null,
    baselineState:
      storedOccurrence?.baselineAmount === null ||
      storedOccurrence?.baselineAmount === undefined
        ? 'derived'
        : 'stored',
    plannedAmount,
    actualAmount:
      storedOccurrence?.actualAmount === null ||
      storedOccurrence?.actualAmount === undefined
        ? null
        : Math.abs(Number(storedOccurrence.actualAmount || 0)),
    status,
    isUnplannedActual:
      status === 'actual' &&
      !source &&
      Number(storedOccurrence?.baselineAmount || 0) === 0 &&
      Number(storedOccurrence?.plannedAmount || 0) === 0
  };
}

function resolveOccurrenceOrThrow(scenario, occurrenceKey) {
  if (!occurrenceKey) {
    throw new OccurrenceCommandError(
      'occurrence-key-required',
      'occurrenceKey is required.'
    );
  }
  const storedIndex = findStoredOccurrenceIndex(scenario, occurrenceKey);
  const storedOccurrence =
    storedIndex >= 0 ? scenario.transactionOccurrences[storedIndex] : null;
  const parsedKey = parseLinkedOccurrenceKey(occurrenceKey);
  const scheduledDate =
    storedOccurrence?.scheduledDate || parsedKey?.scheduledDate || null;
  if (!scheduledDate) {
    throw new OccurrenceCommandError(
      'occurrence-not-found',
      `Occurrence ${occurrenceKey} was not found.`,
      { occurrenceKey }
    );
  }

  const { occurrences, diagnostics } = resolveScenarioOccurrences({
    scenario,
    startDate: scheduledDate,
    endDate: scheduledDate
  });
  const conflicts = diagnostics.filter(
    (diagnostic) => String(diagnostic?.occurrenceKey || '') === String(occurrenceKey)
  );
  if (conflicts.length) {
    throw new OccurrenceCommandError(
      'occurrence-conflict',
      `Occurrence ${occurrenceKey} cannot be edited until its resolver diagnostics are repaired.`,
      { occurrenceKey, diagnostics: conflicts }
    );
  }

  const resolved = occurrences.find(
    (occurrence) => String(occurrence?.occurrenceKey || '') === String(occurrenceKey)
  );
  if (resolved) {
    return { occurrence: resolved, storedIndex, storedOccurrence };
  }
  if (storedOccurrence) {
    return {
      occurrence: fallbackOccurrenceFromStored(scenario, storedOccurrence),
      storedIndex,
      storedOccurrence
    };
  }
  throw new OccurrenceCommandError(
    'occurrence-not-found',
    `Occurrence ${occurrenceKey} was not found.`,
    { occurrenceKey }
  );
}

function validateMovement(scenario, movement) {
  const primaryAccountId = positiveId(
    movement.primaryAccountId,
    'primaryAccountId'
  );
  const secondaryAccountId = positiveId(
    movement.secondaryAccountId,
    'secondaryAccountId',
    { nullable: true }
  );
  const transactionTypeId = Number(movement.transactionTypeId);
  if (transactionTypeId !== 1 && transactionTypeId !== 2) {
    throw new OccurrenceCommandError(
      'invalid-transaction-type',
      'transactionTypeId must be 1 (Money In) or 2 (Money Out).'
    );
  }

  const accountIds = new Set(
    (scenario.accounts || []).map((account) => Number(account?.id)).filter(Boolean)
  );
  if (accountIds.size && !accountIds.has(primaryAccountId)) {
    throw new OccurrenceCommandError(
      'account-not-found',
      `Primary account ${primaryAccountId} was not found.`
    );
  }
  if (accountIds.size && secondaryAccountId && !accountIds.has(secondaryAccountId)) {
    throw new OccurrenceCommandError(
      'account-not-found',
      `Secondary account ${secondaryAccountId} was not found.`
    );
  }
  return { primaryAccountId, secondaryAccountId, transactionTypeId };
}

function createOccurrenceSkeleton(scenario, occurrence, timestamp) {
  const sourceTransactionId =
    occurrence?.sourceTransactionId === null ||
    occurrence?.sourceTransactionId === undefined
      ? null
      : positiveId(occurrence.sourceTransactionId, 'sourceTransactionId');
  const id = allocateNextId(scenario.transactionOccurrences);
  return {
    id,
    sourceTransactionId,
    occurrenceKey: String(occurrence?.occurrenceKey || `occurrence:${id}`),
    scheduledDate: normalizeDate(occurrence?.scheduledDate, 'scheduledDate'),
    plannedDate: null,
    actualDate: null,
    baselineAmount: null,
    baselinePrimaryAccountId: null,
    baselineSecondaryAccountId: null,
    baselineTransactionTypeId: null,
    baselineSnapshotVersion: null,
    plannedAmount: null,
    actualAmount: null,
    status: VALID_STATUSES.has(occurrence?.status) ? occurrence.status : 'planned',
    origin: VALID_ORIGINS.has(occurrence?.origin)
      ? occurrence.origin
      : (sourceTransactionId ? 'generated' : 'manual'),
    actualSnapshotVersion: null,
    primaryAccountId: null,
    secondaryAccountId: null,
    transactionTypeId: null,
    description: null,
    tags: null,
    transactionGroupId: null,
    transactionGroupRole: occurrence?.transactionGroupRole ?? null,
    transactionGroupAccountGroupId: null,
    capitalAmount: null,
    interestAmount: null,
    isOverride: false,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function upsertOccurrence(
  scenario,
  occurrence,
  patch,
  timestamp,
  { isOverride = true } = {}
) {
  let index = findStoredOccurrenceIndex(scenario, occurrence.occurrenceKey);
  const current =
    index >= 0
      ? scenario.transactionOccurrences[index]
      : createOccurrenceSkeleton(scenario, occurrence, timestamp);
  const next = {
    ...current,
    ...clonePlain(patch),
    id: current.id,
    sourceTransactionId:
      patch?.sourceTransactionId !== undefined
        ? patch.sourceTransactionId
        : current.sourceTransactionId,
    occurrenceKey: current.occurrenceKey,
    scheduledDate: current.scheduledDate,
    isOverride:
      typeof patch?.isOverride === 'boolean'
        ? patch.isOverride
        : (typeof current.isOverride === 'boolean' ? current.isOverride || isOverride : isOverride),
    createdAt: current.createdAt || timestamp,
    updatedAt: timestamp
  };

  if (index >= 0) {
    scenario.transactionOccurrences[index] = next;
  } else {
    scenario.transactionOccurrences.push(next);
    index = scenario.transactionOccurrences.length - 1;
  }
  return { record: next, index };
}

function markerContainsDate(scenario, dateKey) {
  return Boolean(findBaselinePeriodContainingDate(scenario, dateKey));
}

function findBaselinePeriodContainingDate(scenario, dateKey) {
  return (scenario.baselinePeriods || []).find(
    (period) => dateKey >= period.startDate && dateKey <= period.endDate
  ) || null;
}

function freezePeriodInScenario(scenario, rawPeriod, timestamp) {
  const period = normalizePeriod(rawPeriod);
  const identity = periodIdentity(period);
  const existingMarker = scenario.baselinePeriods.find(
    (candidate) => periodIdentity(normalizePeriod(candidate)) === identity
  );
  if (existingMarker) {
    return { period: existingMarker, affectedOccurrenceKeys: [] };
  }

  const { occurrences, diagnostics } = resolveScenarioOccurrences({
    scenario,
    startDate: period.startDate,
    endDate: period.endDate
  });
  if (diagnostics.length) {
    throw new OccurrenceCommandError(
      'baseline-resolution-conflict',
      'The period baseline cannot be frozen until occurrence diagnostics are repaired.',
      { period, diagnostics }
    );
  }

  const affectedOccurrenceKeys = [];
  occurrences.forEach((occurrence) => {
    const storedIndex = findStoredOccurrenceIndex(scenario, occurrence.occurrenceKey);
    const current =
      storedIndex >= 0 ? scenario.transactionOccurrences[storedIndex] : null;
    if (current?.baselineAmount !== null && current?.baselineAmount !== undefined) {
      return;
    }

    const baselineAmount = occurrence.isUnplannedActual
      ? 0
      : absoluteAmount(occurrence.plannedAmount, 'plannedAmount');
    const patch = {
      baselineAmount,
      ...snapshotBaselineMetadata(occurrence),
      ...(occurrence.status === 'actual'
        ? {
          ...snapshotOccurrenceMetadata(occurrence),
          plannedAmount: absoluteAmount(occurrence.plannedAmount, 'plannedAmount'),
          actualAmount: absoluteAmount(occurrence.actualAmount, 'actualAmount'),
          actualDate: normalizeDate(occurrence.actualDate, 'actualDate'),
          status: 'actual'
        }
        : {}),
      ...(occurrence.status === 'skipped'
        ? {
          plannedAmount: absoluteAmount(occurrence.plannedAmount, 'plannedAmount'),
          status: 'skipped'
        }
        : {}),
      isOverride: current
        ? current.isOverride !== false
        : occurrence.status !== 'planned'
    };
    upsertOccurrence(
      scenario,
      occurrence,
      patch,
      timestamp,
      { isOverride: occurrence.status !== 'planned' }
    );
    affectedOccurrenceKeys.push(occurrence.occurrenceKey);
  });

  const marker = {
    periodTypeId: period.periodTypeId,
    startDate: period.startDate,
    endDate: period.endDate,
    frozenAt: timestamp
  };
  scenario.baselinePeriods.push(marker);
  return { period: marker, affectedOccurrenceKeys };
}

function normalizeOccurrencePlanPatch(updates = {}) {
  const patch = {};
  Object.keys(updates || {}).forEach((field) => {
    if (!OCCURRENCE_PLAN_FIELDS.has(field)) {
      throw new OccurrenceCommandError(
        'unsupported-occurrence-change',
        `${field} cannot be changed by updateOccurrenceOnly.`,
        { field }
      );
    }
  });

  if (hasOwn(updates, 'plannedAmount')) {
    patch.plannedAmount = absoluteAmount(
      updates.plannedAmount,
      'plannedAmount',
      { nullable: true }
    );
  }
  if (hasOwn(updates, 'status')) {
    const status = String(updates.status || '').trim().toLowerCase();
    if (status !== 'planned') {
      throw new OccurrenceCommandError(
        'invalid-status-transition',
        'updateOccurrenceOnly can only restore an occurrence to planned.'
      );
    }
    patch.status = 'planned';
    patch.actualAmount = null;
    patch.actualDate = null;
  }
  if (hasOwn(updates, 'plannedDate')) {
    patch.plannedDate = normalizeDate(
      updates.plannedDate,
      'plannedDate',
      { nullable: true }
    );
  }
  if (hasOwn(updates, 'primaryAccountId')) {
    patch.primaryAccountId = positiveId(
      updates.primaryAccountId,
      'primaryAccountId',
      { nullable: true }
    );
  }
  if (hasOwn(updates, 'secondaryAccountId')) {
    patch.secondaryAccountId = positiveId(
      updates.secondaryAccountId,
      'secondaryAccountId',
      { nullable: true }
    );
  }
  if (hasOwn(updates, 'transactionTypeId')) {
    const id = Number(updates.transactionTypeId);
    if (id !== 1 && id !== 2) {
      throw new OccurrenceCommandError(
        'invalid-transaction-type',
        'transactionTypeId must be 1 or 2.'
      );
    }
    patch.transactionTypeId = id;
  }
  if (hasOwn(updates, 'description')) {
    patch.description =
      updates.description === null ? null : String(updates.description || '').trim();
  }
  if (hasOwn(updates, 'lineItems')) {
    patch.lineItems = normalizeLineItems(updates.lineItems);
    if (patch.lineItems.length) {
      patch.plannedAmount = lineItemsTotal(patch.lineItems);
    }
  }
  if (hasOwn(updates, 'tags')) {
    if (updates.tags !== null && !Array.isArray(updates.tags)) {
      throw new OccurrenceCommandError('invalid-tags', 'tags must be an array or null.');
    }
    patch.tags = updates.tags === null ? null : [...updates.tags];
  }
  if (hasOwn(updates, 'transactionGroupId')) {
    patch.transactionGroupId = updates.transactionGroupId ?? null;
  }
  if (hasOwn(updates, 'transactionGroupRole')) {
    patch.transactionGroupRole =
      updates.transactionGroupRole === null
        ? null
        : normalizeRole(updates.transactionGroupRole) || null;
  }
  if (hasOwn(updates, 'transactionGroupAccountGroupId')) {
    patch.transactionGroupAccountGroupId = positiveId(
      updates.transactionGroupAccountGroupId,
      'transactionGroupAccountGroupId',
      { nullable: true }
    );
  }
  if (hasOwn(updates, 'capitalAmount')) {
    patch.capitalAmount = absoluteAmount(
      updates.capitalAmount,
      'capitalAmount',
      { nullable: true }
    );
  }
  if (hasOwn(updates, 'interestAmount')) {
    patch.interestAmount = absoluteAmount(
      updates.interestAmount,
      'interestAmount',
      { nullable: true }
    );
  }
  return patch;
}

function normalizeRuleUpdates(updates = {}) {
  Object.keys(updates || {}).forEach((field) => {
    if (!RULE_CHANGE_FIELDS.has(field)) {
      throw new OccurrenceCommandError(
        'unsupported-series-change',
        `${field} cannot be changed by a series command.`,
        { field }
      );
    }
  });
  const patch = clonePlain(updates || {});
  if (!hasOwn(patch, 'amount') && hasOwn(patch, 'plannedAmount')) {
    patch.amount = patch.plannedAmount;
  }
  // plannedDate is an occurrence-only timing override. A series revision keeps
  // its immutable split boundary and derives future timing from recurrence.
  delete patch.plannedAmount;
  delete patch.plannedDate;
  if (hasOwn(patch, 'amount')) {
    patch.amount = absoluteAmount(patch.amount, 'amount');
  }
  if (hasOwn(patch, 'primaryAccountId')) {
    patch.primaryAccountId = positiveId(patch.primaryAccountId, 'primaryAccountId');
  }
  if (hasOwn(patch, 'secondaryAccountId')) {
    patch.secondaryAccountId = positiveId(
      patch.secondaryAccountId,
      'secondaryAccountId',
      { nullable: true }
    );
  }
  if (hasOwn(patch, 'transactionTypeId')) {
    const id = Number(patch.transactionTypeId);
    if (id !== 1 && id !== 2) {
      throw new OccurrenceCommandError(
        'invalid-transaction-type',
        'transactionTypeId must be 1 or 2.'
      );
    }
    patch.transactionTypeId = id;
  }
  if (hasOwn(patch, 'description')) {
    patch.description = String(patch.description || '').trim();
  }
  if (hasOwn(patch, 'lineItems')) {
    patch.lineItems = normalizeLineItems(patch.lineItems);
    if (patch.lineItems.length) patch.amount = lineItemsTotal(patch.lineItems);
  }
  if (hasOwn(patch, 'tags')) {
    if (!Array.isArray(patch.tags)) {
      throw new OccurrenceCommandError('invalid-tags', 'tags must be an array.');
    }
    patch.tags = [...patch.tags];
  }
  return patch;
}

function normalizeSplitSetUpdates(updates = {}) {
  const allowed = new Set([
    'description',
    'strategy',
    'payingAccountId',
    'targetAccountId',
    'totalAmount',
    'recurrence',
    'tags',
    'interestSource',
    'customRate'
  ]);
  Object.keys(updates || {}).forEach((field) => {
    if (!allowed.has(field)) {
      throw new OccurrenceCommandError(
        'unsupported-split-set-change',
        `${field} cannot be changed by updateSplitSeries.`,
        { field }
      );
    }
  });
  const patch = clonePlain(updates || {});
  if (hasOwn(patch, 'description')) {
    patch.description = String(patch.description || '').trim();
  }
  if (hasOwn(patch, 'strategy')) {
    const strategy = String(patch.strategy || '').trim();
    if (!VALID_SPLIT_STRATEGIES.has(strategy)) {
      throw new OccurrenceCommandError(
        'invalid-split-strategy',
        'Split strategy must be auto_rate, top_down, or manual.'
      );
    }
    patch.strategy = strategy;
  }
  for (const field of ['payingAccountId', 'targetAccountId']) {
    if (hasOwn(patch, field)) {
      patch[field] = positiveId(patch[field], field, { nullable: true });
    }
  }
  if (hasOwn(patch, 'totalAmount')) {
    patch.totalAmount = absoluteAmount(patch.totalAmount, 'totalAmount');
  }
  if (hasOwn(patch, 'tags')) {
    if (!Array.isArray(patch.tags)) {
      throw new OccurrenceCommandError('invalid-tags', 'tags must be an array.');
    }
    patch.tags = [...patch.tags];
  }
  if (hasOwn(patch, 'interestSource')) {
    const source = String(patch.interestSource || '').trim();
    if (!VALID_INTEREST_SOURCES.has(source)) {
      throw new OccurrenceCommandError(
        'invalid-interest-source',
        'interestSource must be account_rate, custom_rate, manual, or none.'
      );
    }
    patch.interestSource = source;
  }
  if (hasOwn(patch, 'customRate')) {
    patch.customRate = absoluteAmount(
      patch.customRate,
      'customRate',
      { nullable: true }
    );
  }
  return patch;
}

function normalizeSplitComponentUpdates(componentUpdates = []) {
  if (!Array.isArray(componentUpdates) || !componentUpdates.length) {
    throw new OccurrenceCommandError(
      'split-component-updates-required',
      'At least one split component update is required.'
    );
  }
  const updatesByRole = new Map();
  componentUpdates.forEach((entry, index) => {
    const role = normalizeRole(entry?.role);
    if (!role) {
      throw new OccurrenceCommandError(
        'split-component-role-required',
        `componentUpdates[${index}].role is required.`
      );
    }
    if (updatesByRole.has(role)) {
      throw new OccurrenceCommandError(
        'duplicate-split-component-role',
        `Split component role ${role} was provided more than once.`
      );
    }
    const rawUpdates = { ...(entry || {}) };
    delete rawUpdates.role;
    updatesByRole.set(role, normalizeRuleUpdates(rawUpdates));
  });
  return updatesByRole;
}

function recurrenceTypeId(recurrence) {
  const raw = recurrence?.recurrenceType ?? recurrence?.recurrenceTypeId;
  return Number(typeof raw === 'object' ? raw?.id : raw);
}

export function anchorRecurrenceToDate(recurrence, dateKey) {
  const anchoredDate = normalizeDate(dateKey, 'scheduledDate');
  const parsed = parseDateOnly(anchoredDate);
  const anchored = {
    ...clonePlain(recurrence),
    startDate: anchoredDate
  };
  const typeId = recurrenceTypeId(anchored);

  if (typeId === 3) anchored.dayOfWeek = parsed.getDay();
  if (typeId === 4) anchored.dayOfMonth = parsed.getDate();
  if (typeId === 5) {
    anchored.weekOfMonth = Math.min(5, Math.ceil(parsed.getDate() / 7));
    anchored.dayOfWeekInMonth = parsed.getDay() || 7;
  }
  if (typeId === 6) {
    const quarterStart = new Date(
      parsed.getFullYear(),
      Math.floor(parsed.getMonth() / 3) * 3,
      1
    );
    anchored.dayOfQuarter = Math.floor((parsed - quarterStart) / 86400000) + 1;
  }
  if (typeId === 7) {
    anchored.month = parsed.getMonth() + 1;
    anchored.dayOfYear = parsed.getDate();
  }
  return anchored;
}

function isRecurringRule(rule) {
  const typeId = recurrenceTypeId(rule?.recurrence);
  return Boolean(typeId && typeId !== 1);
}

function ruleStartDate(rule) {
  return (
    rule?.activeFrom ||
    rule?.recurrence?.startDate ||
    rule?.effectiveDate ||
    null
  );
}

function applyRulePatch(rule, rawUpdates, timestamp, { startDate = null, endDate } = {}) {
  const updates = normalizeRuleUpdates(rawUpdates);
  const next = { ...rule, ...updates };
  const baseRecurrence = clonePlain(updates.recurrence || rule.recurrence || null);
  if (baseRecurrence) {
    if (startDate) baseRecurrence.startDate = startDate;
    if (endDate !== undefined) baseRecurrence.endDate = endDate;
    next.recurrence = baseRecurrence;
  }
  if (startDate) {
    next.effectiveDate = startDate;
    next.activeFrom = startDate;
  }
  if (endDate !== undefined) next.activeTo = endDate;
  next.updatedAt = timestamp;
  return next;
}

function occurrencePatchForRuleChanges(rulePatch = {}) {
  const patch = {};
  if (hasOwn(rulePatch, 'amount')) patch.plannedAmount = rulePatch.amount;
  for (const field of [
    'primaryAccountId',
    'secondaryAccountId',
    'transactionTypeId',
    'description',
    'tags',
    'periodicChange',
    'recurrence',
    'lineItems'
  ]) {
    if (hasOwn(rulePatch, field)) patch[field] = clonePlain(rulePatch[field]);
  }
  return patch;
}

function makeUniqueGroupId(scenario, oldGroupId, seedId) {
  const used = new Set(
    (scenario.splitTransactionSets || []).map((set) => String(set?.id || ''))
  );
  let candidate = `${oldGroupId}:segment:${seedId}`;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${oldGroupId}:segment:${seedId}:${suffix++}`;
  }
  return candidate;
}

function splitSeriesAtOccurrence(
  scenario,
  occurrence,
  rawUpdates,
  timestamp
) {
  const sourceId = Number(occurrence?.sourceTransactionId);
  const sourceIndex = scenario.transactions.findIndex(
    (transaction) => Number(transaction?.id) === sourceId
  );
  if (sourceIndex === -1) {
    throw new OccurrenceCommandError(
      'linked-rule-not-found',
      `Source transaction ${occurrence?.sourceTransactionId} was not found.`
    );
  }
  const sourceRule = scenario.transactions[sourceIndex];
  if (!isRecurringRule(sourceRule)) {
    throw new OccurrenceCommandError(
      'recurring-rule-required',
      'This command requires an occurrence generated by a recurring rule.'
    );
  }
  if (occurrence.status !== 'planned') {
    throw new OccurrenceCommandError(
      'actual-history-protected',
      'Series edits can only start from an unresolved planned occurrence.'
    );
  }
  const boundary = normalizeDate(occurrence.scheduledDate, 'scheduledDate');
  const sourceGroupId = String(sourceRule?.transactionGroupId || '').trim();
  const groupRules = sourceGroupId
    ? scenario.transactions.filter(
      (transaction) =>
        String(transaction?.transactionGroupId || '').trim() === sourceGroupId &&
        statusName(transaction) === 'planned'
    )
    : [sourceRule];

  const sourceStart = normalizeDate(ruleStartDate(sourceRule), 'rule startDate');
  const sourceEnd = sourceRule?.activeTo || sourceRule?.recurrence?.endDate || null;
  if (boundary < sourceStart || (sourceEnd && boundary > sourceEnd)) {
    throw new OccurrenceCommandError(
      'occurrence-outside-series-segment',
      'The selected occurrence is outside its linked rule segment.'
    );
  }
  const updates = normalizeRuleUpdates(rawUpdates);
  const sourceRole = normalizeRole(sourceRule.transactionGroupRole);

  if (sourceStart >= boundary) {
    const rulePatchesBySourceId = new Map();
    groupRules.forEach((rule) => {
      const index = scenario.transactions.findIndex(
        (candidate) => Number(candidate.id) === Number(rule.id)
      );
      const roleMatches =
        !sourceGroupId ||
        normalizeRole(rule.transactionGroupRole) === sourceRole;
      const rolePatch = roleMatches
        ? updates
        : (hasOwn(updates, 'recurrence') ? { recurrence: updates.recurrence } : {});
      rulePatchesBySourceId.set(Number(rule.id), rolePatch);
      scenario.transactions[index] = applyRulePatch(
        rule,
        rolePatch,
        timestamp,
        {
          startDate: ruleStartDate(rule),
          endDate: rule?.recurrence?.endDate ?? rule?.activeTo ?? null
        }
      );
    });
    scenario.transactionOccurrences = scenario.transactionOccurrences.map(
      (storedOccurrence) => {
        const rulePatch = rulePatchesBySourceId.get(
          Number(storedOccurrence?.sourceTransactionId)
        );
        if (
          !rulePatch ||
          storedOccurrence?.scheduledDate < boundary ||
          statusName(storedOccurrence) === 'actual'
        ) {
          return storedOccurrence;
        }
        return {
          ...storedOccurrence,
          ...occurrencePatchForRuleChanges(rulePatch),
          updatedAt: timestamp
        };
      }
    );
    return {
      occurrenceKey: occurrence.occurrenceKey,
      createdTransactionIds: [],
      newSourceIdsByOldId: new Map(),
      seriesRootId: Number(sourceRule.seriesRootId || sourceRule.id)
    };
  }

  const oldEndDate = addDays(boundary, -1);
  let nextTransactionId = allocateNextId(scenario.transactions);
  const rootId = Number(sourceRule.seriesRootId || sourceRule.id);
  const newSourceIdsByOldId = new Map();
  const rulePatchesByOldId = new Map();
  const createdRules = [];
  const newGroupId = sourceGroupId
    ? makeUniqueGroupId(scenario, sourceGroupId, nextTransactionId)
    : null;

  groupRules.forEach((rule) => {
    const index = scenario.transactions.findIndex(
      (candidate) => Number(candidate.id) === Number(rule.id)
    );
    const originalEnd = rule?.recurrence?.endDate ?? rule?.activeTo ?? null;
    const boundedEnd = originalEnd && originalEnd < oldEndDate
      ? originalEnd
      : oldEndDate;
    scenario.transactions[index] = applyRulePatch(
      {
        ...rule,
        seriesRootId: Number(rule.seriesRootId || rootId)
      },
      {},
      timestamp,
      { endDate: boundedEnd }
    );

    const newId = nextTransactionId++;
    const roleMatches =
      !sourceGroupId ||
      normalizeRole(rule.transactionGroupRole) === sourceRole;
    const rolePatch = roleMatches
      ? updates
      : (hasOwn(updates, 'recurrence') ? { recurrence: updates.recurrence } : {});
    rulePatchesByOldId.set(Number(rule.id), rolePatch);
    let nextRule = applyRulePatch(
      {
        ...clonePlain(rule),
        id: newId,
        transactionGroupId: newGroupId || rule.transactionGroupId || null,
        seriesRootId: Number(rule.seriesRootId || rootId),
        supersedesTransactionId: Number(rule.id),
        status: { name: 'planned', actualAmount: null, actualDate: null },
        createdAt: timestamp,
        updatedAt: timestamp
      },
      rolePatch,
      timestamp,
      {
        startDate: boundary,
        endDate: hasOwn(rolePatch, 'recurrence')
          ? (rolePatch.recurrence?.endDate ?? originalEnd)
          : originalEnd
      }
    );
    if (!isRecurringRule(nextRule)) {
      throw new OccurrenceCommandError(
        'recurring-rule-required',
        'A this-and-future change must keep the replacement rule recurring.'
      );
    }
    createdRules.push(nextRule);
    newSourceIdsByOldId.set(Number(rule.id), newId);
  });
  scenario.transactions.push(...createdRules);

  if (sourceGroupId && Array.isArray(scenario.splitTransactionSets)) {
    const setIndex = scenario.splitTransactionSets.findIndex(
      (set) => String(set?.id || '') === sourceGroupId
    );
    if (setIndex >= 0) {
      const oldSet = scenario.splitTransactionSets[setIndex];
      const oldSetEnd = oldSet?.recurrence?.endDate ?? oldSet?.activeTo ?? null;
      const boundComponentRecurrence = (component, startDate, endDate) => {
        const sourceRecurrence =
          hasOwn(updates, 'recurrence')
            ? updates.recurrence
            : component?.recurrence;
        return sourceRecurrence
          ? {
            ...clonePlain(sourceRecurrence),
            ...(startDate ? { startDate } : {}),
            endDate
          }
          : sourceRecurrence;
      };
      scenario.splitTransactionSets[setIndex] = {
        ...clonePlain(oldSet),
        recurrence: oldSet?.recurrence
          ? { ...clonePlain(oldSet.recurrence), endDate: oldEndDate }
          : oldSet?.recurrence,
        components: (oldSet.components || []).map((component) => ({
          ...clonePlain(component),
          recurrence: component?.recurrence
            ? {
              ...clonePlain(component.recurrence),
              endDate: oldEndDate
            }
            : component?.recurrence
        })),
        seriesRootId: oldSet.seriesRootId || sourceGroupId,
        activeTo: oldEndDate,
        updatedAt: timestamp
      };
      const nextComponents = (oldSet.components || []).map((component) => {
        const roleMatches = normalizeRole(component?.role) === sourceRole;
        const nextComponent = {
          ...clonePlain(component),
          recurrence: boundComponentRecurrence(
            component,
            boundary,
            component?.recurrence?.endDate ?? oldSetEnd
          )
        };
        if (!roleMatches) return nextComponent;
        if (hasOwn(updates, 'amount')) {
          nextComponent.value = updates.amount;
          if (hasOwn(nextComponent, 'amount')) nextComponent.amount = updates.amount;
        }
        if (hasOwn(updates, 'secondaryAccountId')) {
          nextComponent.accountId = updates.secondaryAccountId;
          if (hasOwn(nextComponent, 'secondaryAccountId')) {
            nextComponent.secondaryAccountId = updates.secondaryAccountId;
          }
        }
        if (hasOwn(updates, 'transactionTypeId')) {
          nextComponent.transactionTypeId = updates.transactionTypeId;
        }
        if (hasOwn(updates, 'description')) {
          nextComponent.description = updates.description;
        }
        if (hasOwn(updates, 'periodicChange')) {
          nextComponent.periodicChange = clonePlain(updates.periodicChange);
        }
        return nextComponent;
      });
      const nextSet = {
        ...clonePlain(oldSet),
        id: newGroupId,
        recurrence: (updates.recurrence || oldSet?.recurrence)
          ? {
            ...clonePlain(updates.recurrence || oldSet.recurrence),
            startDate: boundary,
            endDate: updates.recurrence?.endDate ?? oldSetEnd
          }
          : oldSet?.recurrence,
        components: nextComponents,
        seriesRootId: oldSet.seriesRootId || sourceGroupId,
        supersedesTransactionGroupId: sourceGroupId,
        activeFrom: boundary,
        activeTo: oldSetEnd,
        createdAt: timestamp,
        updatedAt: timestamp
      };
      if (hasOwn(updates, 'primaryAccountId')) {
        nextSet.payingAccountId = updates.primaryAccountId;
      }
      nextSet.totalAmount = nextComponents.reduce(
        (sum, component) => sum + Math.abs(Number(component?.value ?? component?.amount ?? 0)),
        0
      );
      scenario.splitTransactionSets.push(nextSet);
    }
  }

  scenario.transactionOccurrences = scenario.transactionOccurrences.map((storedOccurrence) => {
    const newSourceId = newSourceIdsByOldId.get(
      Number(storedOccurrence?.sourceTransactionId)
    );
    if (
      !newSourceId ||
      storedOccurrence?.scheduledDate < boundary ||
      statusName(storedOccurrence) === 'actual'
    ) {
      return storedOccurrence;
    }
    const nextRole = normalizeRole(storedOccurrence?.transactionGroupRole);
    const rulePatch = rulePatchesByOldId.get(
      Number(storedOccurrence?.sourceTransactionId)
    ) || {};
    return {
      ...storedOccurrence,
      ...occurrencePatchForRuleChanges(rulePatch),
      sourceTransactionId: newSourceId,
      occurrenceKey: createLinkedOccurrenceKey(
        newSourceId,
        storedOccurrence.scheduledDate,
        nextRole
      ),
      transactionGroupId: newGroupId || storedOccurrence.transactionGroupId || null,
      updatedAt: timestamp
    };
  });

  const newSourceId = newSourceIdsByOldId.get(sourceId);
  return {
    occurrenceKey: createLinkedOccurrenceKey(
      newSourceId,
      boundary,
      occurrence.transactionGroupRole
    ),
    createdTransactionIds: createdRules.map((rule) => rule.id),
    newSourceIdsByOldId,
    seriesRootId: rootId
  };
}

function applyChangesToFutureSegments(
  scenario,
  seriesRootId,
  boundary,
  changes,
  excludedIds,
  timestamp,
  targetRole = null
) {
  const excluded = new Set(excludedIds.map(Number));
  const normalizedTargetRole = normalizeRole(targetRole);
  const affectedGroupIds = new Set();
  scenario.transactions = scenario.transactions.map((rule) => {
    if (excluded.has(Number(rule.id))) return rule;
    const root = Number(rule.seriesRootId || rule.id);
    const start = ruleStartDate(rule);
    if (root !== Number(seriesRootId) || !start || start < boundary) return rule;
    const groupId = String(rule?.transactionGroupId || '').trim();
    if (groupId) affectedGroupIds.add(groupId);
    const roleMatches =
      !groupId ||
      normalizeRole(rule?.transactionGroupRole) === normalizedTargetRole;
    const ruleChanges = roleMatches
      ? changes
      : (hasOwn(changes, 'recurrence') ? { recurrence: changes.recurrence } : {});
    const end = rule?.recurrence?.endDate ?? rule?.activeTo ?? null;
    return applyRulePatch(rule, ruleChanges, timestamp, {
      startDate: start,
      endDate: end
    });
  });

  if (!affectedGroupIds.size || !Array.isArray(scenario.splitTransactionSets)) return;
  scenario.splitTransactionSets = scenario.splitTransactionSets.map((set) => {
    const groupId = String(set?.id || '').trim();
    if (!affectedGroupIds.has(groupId)) return set;
    const setStart = set?.activeFrom || set?.recurrence?.startDate || set?.effectiveDate || boundary;
    const setEnd = set?.activeTo || set?.recurrence?.endDate || null;
    const components = (set.components || []).map((component) => {
      const roleMatches =
        normalizeRole(component?.role) === normalizedTargetRole;
      const next = {
        ...clonePlain(component),
        recurrence: hasOwn(changes, 'recurrence')
          ? {
            ...clonePlain(changes.recurrence),
            startDate: component?.recurrence?.startDate || setStart,
            endDate: component?.recurrence?.endDate ?? setEnd
          }
          : clonePlain(component?.recurrence || null)
      };
      if (!roleMatches) return next;
      if (hasOwn(changes, 'amount')) {
        next.value = changes.amount;
        if (hasOwn(next, 'amount')) next.amount = changes.amount;
      }
      if (hasOwn(changes, 'secondaryAccountId')) {
        next.accountId = changes.secondaryAccountId;
        if (hasOwn(next, 'secondaryAccountId')) {
          next.secondaryAccountId = changes.secondaryAccountId;
        }
      }
      if (hasOwn(changes, 'transactionTypeId')) {
        next.transactionTypeId = changes.transactionTypeId;
      }
      if (hasOwn(changes, 'description')) next.description = changes.description;
      if (hasOwn(changes, 'periodicChange')) {
        next.periodicChange = clonePlain(changes.periodicChange);
      }
      return next;
    });
    const nextSet = {
      ...clonePlain(set),
      components,
      recurrence: hasOwn(changes, 'recurrence')
        ? {
          ...clonePlain(changes.recurrence),
          startDate: set?.recurrence?.startDate || setStart,
          endDate: set?.recurrence?.endDate ?? setEnd
        }
        : clonePlain(set?.recurrence || null),
      totalAmount: components.reduce(
        (sum, component) => sum + Math.abs(Number(component?.value ?? component?.amount ?? 0)),
        0
      ),
      updatedAt: timestamp
    };
    if (hasOwn(changes, 'primaryAccountId')) {
      nextSet.payingAccountId = changes.primaryAccountId;
    }
    return nextSet;
  });
}

function applySplitComponentPatch(component, updates, {
  sharedRecurrence = null,
  segmentStart = null,
  segmentEnd = null
} = {}) {
  const next = { ...clonePlain(component) };
  if (hasOwn(updates, 'amount')) {
    next.value = updates.amount;
    if (hasOwn(next, 'amount')) next.amount = updates.amount;
  }
  if (hasOwn(updates, 'secondaryAccountId')) {
    next.accountId = updates.secondaryAccountId;
    if (hasOwn(next, 'secondaryAccountId')) {
      next.secondaryAccountId = updates.secondaryAccountId;
    }
  }
  if (hasOwn(updates, 'transactionTypeId')) {
    next.transactionTypeId = updates.transactionTypeId;
  }
  if (hasOwn(updates, 'description')) next.description = updates.description;
  if (hasOwn(updates, 'periodicChange')) {
    next.periodicChange = clonePlain(updates.periodicChange);
  }

  const recurrence = sharedRecurrence || updates.recurrence || null;
  if (recurrence) {
    next.recurrence = {
      ...clonePlain(recurrence),
      startDate:
        next?.recurrence?.startDate ||
        segmentStart ||
        recurrence?.startDate ||
        null,
      endDate:
        next?.recurrence?.endDate ??
        segmentEnd ??
        recurrence?.endDate ??
        null
    };
  }
  return next;
}

function applySplitUpdatesToGroups(
  scenario,
  groupIds,
  updatesByRole,
  setUpdates,
  timestamp
) {
  const affectedGroupIds = new Set(groupIds);
  const sharedRecurrence = setUpdates?.recurrence || null;
  const payingAccountId = hasOwn(setUpdates, 'payingAccountId')
    ? setUpdates.payingAccountId
    : null;

  scenario.transactions = (scenario.transactions || []).map((rule) => {
    const groupId = String(rule?.transactionGroupId || '').trim();
    if (!affectedGroupIds.has(groupId)) return rule;
    const role = normalizeRole(rule?.transactionGroupRole);
    const roleUpdates = updatesByRole.get(role) || {};
    const sharedUpdates = {
      ...(payingAccountId ? { primaryAccountId: payingAccountId } : {}),
      ...(sharedRecurrence ? { recurrence: sharedRecurrence } : {}),
      ...(hasOwn(setUpdates, 'tags') ? { tags: setUpdates.tags } : {})
    };
    if (!Object.keys(roleUpdates).length && !Object.keys(sharedUpdates).length) {
      return rule;
    }
    return applyRulePatch(
      rule,
      { ...roleUpdates, ...sharedUpdates },
      timestamp,
      {
        startDate: ruleStartDate(rule),
        endDate: rule?.recurrence?.endDate ?? rule?.activeTo ?? null
      }
    );
  });

  scenario.splitTransactionSets = (scenario.splitTransactionSets || []).map((set) => {
    const groupId = String(set?.id || '').trim();
    if (!affectedGroupIds.has(groupId)) return set;
    const segmentStart =
      set?.activeFrom ||
      set?.recurrence?.startDate ||
      set?.effectiveDate ||
      null;
    const segmentEnd = set?.activeTo ?? set?.recurrence?.endDate ?? null;
    const components = (set.components || []).map((component) => {
      const role = normalizeRole(component?.role);
      const roleUpdates = updatesByRole.get(role) || {};
      return applySplitComponentPatch(component, roleUpdates, {
        sharedRecurrence,
        segmentStart,
        segmentEnd
      });
    });
    const componentTotal = components.reduce(
      (sum, component) =>
        sum + Math.abs(Number(component?.value ?? component?.amount ?? 0)),
      0
    );
    const next = {
      ...clonePlain(set),
      ...clonePlain(setUpdates),
      id: set.id,
      components,
      totalAmount: hasOwn(setUpdates, 'totalAmount')
        ? setUpdates.totalAmount
        : componentTotal,
      createdAt: set.createdAt || timestamp,
      updatedAt: timestamp
    };
    if (sharedRecurrence) {
      next.recurrence = {
        ...clonePlain(sharedRecurrence),
        startDate:
          set?.recurrence?.startDate ||
          segmentStart ||
          sharedRecurrence?.startDate ||
          null,
        endDate:
          set?.recurrence?.endDate ??
          segmentEnd ??
          sharedRecurrence?.endDate ??
          null
      };
    }
    return next;
  });
}

function normalizeReplacementSplitComponents(components = []) {
  if (!Array.isArray(components) || !components.length) {
    throw new OccurrenceCommandError(
      'split-components-required',
      'At least one split line item is required.'
    );
  }
  const seenRoles = new Set();
  const normalized = components.flatMap((component, index) => {
    const role = normalizeRole(component?.role);
    if (!role) {
      throw new OccurrenceCommandError(
        'split-component-role-required',
        `components[${index}].role is required.`
      );
    }
    if (seenRoles.has(role)) {
      throw new OccurrenceCommandError(
        'duplicate-split-component-role',
        `Split component role ${role} was provided more than once.`
      );
    }
    seenRoles.add(role);
    const amount = absoluteAmount(
      component?.amount ?? component?.value,
      `components[${index}].amount`
    );
    if (amount <= 0) return [];
    const accountId = positiveId(
      component?.secondaryAccountId ?? component?.accountId,
      `components[${index}].accountId`
    );
    return [{
      role,
      accountId,
      secondaryAccountId: accountId,
      transactionTypeId: normalizeTransactionTypeId(component?.transactionTypeId),
      amount,
      value: amount,
      description: String(component?.description || '').trim(),
      accountGroupId: positiveId(
        component?.accountGroupId,
        `components[${index}].accountGroupId`,
        { nullable: true }
      ),
      recurrence: clonePlain(component?.recurrence || null),
      periodicChange: clonePlain(component?.periodicChange || null),
      amountMode: String(component?.amountMode || 'fixed').trim().toLowerCase() || 'fixed',
      order: Number.isFinite(Number(component?.order)) ? Number(component.order) : index
    }];
  });
  if (!normalized.length) {
    throw new OccurrenceCommandError(
      'split-components-required',
      'At least one line item must have an account and an amount greater than zero.'
    );
  }
  return normalized;
}

function replaceSplitComponentsInGroups(
  scenario,
  groupIds,
  rawComponents,
  setUpdates,
  timestamp
) {
  const components = normalizeReplacementSplitComponents(rawComponents);
  const affectedGroupIds = new Set(groupIds);

  affectedGroupIds.forEach((groupId) => {
    const setIndex = (scenario.splitTransactionSets || []).findIndex(
      (set) => String(set?.id || '').trim() === groupId
    );
    if (setIndex < 0) {
      throw new OccurrenceCommandError(
        'split-set-not-found',
        `Split transaction set ${groupId} was not found.`
      );
    }
    const sourceSet = scenario.splitTransactionSets[setIndex];
    const groupRules = (scenario.transactions || []).filter(
      (rule) => String(rule?.transactionGroupId || '').trim() === groupId
    );
    if (!groupRules.length) {
      throw new OccurrenceCommandError(
        'split-rules-not-found',
        `Split transaction set ${groupId} has no component rules.`
      );
    }

    const existingByRole = new Map(
      groupRules.map((rule) => [normalizeRole(rule?.transactionGroupRole), rule])
    );
    const nextRoles = new Set(components.map((component) => component.role));
    const removedRules = groupRules.filter(
      (rule) => !nextRoles.has(normalizeRole(rule?.transactionGroupRole))
    );
    const removedSourceIds = new Set(removedRules.map((rule) => Number(rule.id)));
    const segmentStart =
      sourceSet?.activeFrom ||
      sourceSet?.recurrence?.startDate ||
      sourceSet?.effectiveDate ||
      ruleStartDate(groupRules[0]);
    const protectedRemovedHistory = (scenario.transactionOccurrences || []).filter(
      (occurrence) => (
        removedSourceIds.has(Number(occurrence?.sourceTransactionId)) &&
        (!segmentStart || occurrence?.scheduledDate >= segmentStart) &&
        hasProtectedOccurrenceEvidence(occurrence)
      )
    );
    if (protectedRemovedHistory.length) {
      throw new OccurrenceCommandError(
        'split-component-history-conflict',
        'A line item with actual, removed, or frozen history cannot be deleted from this series segment.',
        {
          occurrenceKeys: protectedRemovedHistory.map(
            (occurrence) => occurrence?.occurrenceKey
          )
        }
      );
    }

    if (removedSourceIds.size) {
      scenario.transactions = (scenario.transactions || []).filter(
        (rule) => !removedSourceIds.has(Number(rule?.id))
      );
      scenario.transactionOccurrences = (scenario.transactionOccurrences || []).filter(
        (occurrence) => !removedSourceIds.has(Number(occurrence?.sourceTransactionId))
      );
    }

    const payingAccountId = hasOwn(setUpdates, 'payingAccountId')
      ? setUpdates.payingAccountId
      : positiveId(sourceSet?.payingAccountId, 'payingAccountId');
    const sharedRecurrence = clonePlain(
      setUpdates?.recurrence || sourceSet?.recurrence || groupRules[0]?.recurrence || null
    );
    const segmentEnd = sourceSet?.activeTo ?? sourceSet?.recurrence?.endDate ?? null;
    let nextId = allocateNextId(scenario.transactions);
    const templateRule = groupRules.find(
      (rule) => !removedSourceIds.has(Number(rule?.id))
    ) || groupRules[0];

    components.forEach((component) => {
      const existing = existingByRole.get(component.role) || null;
      const recurrence = component.recurrence || sharedRecurrence;
      const rulePatch = {
        primaryAccountId: payingAccountId,
        secondaryAccountId: component.accountId,
        transactionTypeId: component.transactionTypeId,
        amount: component.amount,
        description: component.description,
        recurrence,
        periodicChange: component.periodicChange,
        tags: hasOwn(setUpdates, 'tags')
          ? [...setUpdates.tags]
          : [...(templateRule?.tags || [])]
      };
      if (existing && !removedSourceIds.has(Number(existing.id))) {
        const index = scenario.transactions.findIndex(
          (rule) => Number(rule?.id) === Number(existing.id)
        );
        scenario.transactions[index] = {
          ...applyRulePatch(existing, rulePatch, timestamp, {
            startDate: ruleStartDate(existing),
            endDate: existing?.activeTo ?? existing?.recurrence?.endDate ?? segmentEnd
          }),
          transactionGroupAccountGroupId: component.accountGroupId
        };
        return;
      }

      const id = nextId++;
      scenario.transactions.push({
        ...clonePlain(templateRule),
        ...rulePatch,
        id,
        effectiveDate: segmentStart,
        transactionGroupId: groupId,
        transactionGroupRole: component.role,
        transactionGroupAccountGroupId: component.accountGroupId,
        status: { name: 'planned', actualAmount: null, actualDate: null },
        seriesRootId: id,
        supersedesTransactionId: null,
        activeFrom: segmentStart,
        activeTo: segmentEnd,
        promotedFromOccurrenceKey: null,
        createdAt: timestamp,
        updatedAt: timestamp
      });
    });

    const storedComponents = components.map((component) => ({
      role: component.role,
      accountId: component.accountId,
      transactionTypeId: component.transactionTypeId,
      accountGroupId: component.accountGroupId,
      description: component.description,
      recurrence: component.recurrence || sharedRecurrence,
      periodicChange: component.periodicChange,
      amountMode: component.amountMode,
      value: component.amount,
      order: component.order
    }));
    scenario.splitTransactionSets[setIndex] = {
      ...clonePlain(sourceSet),
      ...clonePlain(setUpdates),
      id: groupId,
      payingAccountId,
      recurrence: sharedRecurrence,
      components: storedComponents,
      totalAmount: storedComponents.reduce(
        (sum, component) => sum + Math.abs(Number(component.value || 0)),
        0
      ),
      createdAt: sourceSet.createdAt || timestamp,
      updatedAt: timestamp
    };
  });
}

function nextRecurrenceDate(recurrence, afterDate) {
  const normalizedAfter = normalizeDate(afterDate, 'afterDate');
  const start = addDays(normalizedAfter, 1);
  const end = addYears(normalizedAfter, 20);
  const anchored = {
    ...clonePlain(recurrence),
    startDate: recurrence?.startDate || normalizedAfter
  };
  return generateRecurrenceDates(
    anchored,
    parseDateOnly(start),
    parseDateOnly(end)
  )
    .map(formatDateOnly)
    .find((date) => date > normalizedAfter) || null;
}

function hasProtectedOccurrenceEvidence(occurrence) {
  const status = statusName(occurrence);
  return (
    status === 'actual' ||
    status === 'skipped' ||
    Number(occurrence?.actualSnapshotVersion) === 1 ||
    Number(occurrence?.baselineSnapshotVersion) === 1 ||
    (
      occurrence?.baselineAmount !== null &&
      occurrence?.baselineAmount !== undefined &&
      occurrence?.baselineAmount !== ''
    )
  );
}

function preservedHistoryAmount(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const amount = Number(value);
    if (Number.isFinite(amount) && amount >= 0) return Math.abs(amount);
  }
  return 0;
}

function convertSeriesHistoryToManual(occurrence, sourceRule, timestamp) {
  const id = positiveId(occurrence?.id, 'occurrence.id');
  const originalStatus = statusName(occurrence);
  const hasBaseline = (
    occurrence?.baselineAmount !== null &&
    occurrence?.baselineAmount !== undefined
  );
  const status = originalStatus === 'planned' && hasBaseline
    ? 'skipped'
    : originalStatus;
  const plannedAmount = preservedHistoryAmount(
    occurrence?.plannedAmount,
    occurrence?.baselineAmount,
    sourceRule?.amount
  );
  const primaryAccountId = occurrence?.primaryAccountId ??
    occurrence?.baselinePrimaryAccountId ??
    sourceRule?.primaryAccountId ?? null;
  const secondaryAccountId = occurrence?.secondaryAccountId ??
    occurrence?.baselineSecondaryAccountId ??
    sourceRule?.secondaryAccountId ?? null;
  const transactionTypeId = Number(
    occurrence?.transactionTypeId ??
    occurrence?.baselineTransactionTypeId ??
    sourceRule?.transactionTypeId
  ) === 1 ? 1 : 2;
  const tags = Array.from(new Set([
    ...(Array.isArray(occurrence?.tags)
      ? occurrence.tags
      : (Array.isArray(sourceRule?.tags) ? sourceRule.tags : [])),
    'series-history-preserved'
  ]));

  return {
    ...clonePlain(occurrence),
    id,
    sourceTransactionId: null,
    occurrenceKey: `occurrence:${id}`,
    plannedAmount,
    actualAmount: status === 'actual'
      ? preservedHistoryAmount(occurrence?.actualAmount, plannedAmount)
      : null,
    actualDate: status === 'actual'
      ? (occurrence?.actualDate || occurrence?.scheduledDate)
      : null,
    status,
    origin: 'manual',
    actualSnapshotVersion: status === 'actual' ? 1 : null,
    primaryAccountId,
    secondaryAccountId,
    transactionTypeId,
    description: occurrence?.description ?? sourceRule?.description ?? '',
    tags,
    transactionGroupId: null,
    transactionGroupRole: null,
    transactionGroupAccountGroupId: null,
    recurrence: null,
    recurrenceDescription: '',
    periodicChange: null,
    lineItems: Array.isArray(occurrence?.lineItems)
      ? clonePlain(occurrence.lineItems)
      : [],
    baselineAmount: hasBaseline
      ? preservedHistoryAmount(occurrence.baselineAmount)
      : null,
    baselinePrimaryAccountId: hasBaseline
      ? (occurrence?.baselinePrimaryAccountId ?? primaryAccountId)
      : null,
    baselineSecondaryAccountId: hasBaseline
      ? (occurrence?.baselineSecondaryAccountId ?? secondaryAccountId)
      : null,
    baselineTransactionTypeId: hasBaseline
      ? (Number(occurrence?.baselineTransactionTypeId ?? transactionTypeId) === 1 ? 1 : 2)
      : null,
    baselineSnapshotVersion: hasBaseline ? 1 : null,
    isOverride: true,
    createdAt: occurrence?.createdAt || timestamp,
    updatedAt: timestamp
  };
}

function collectSplitGroupLineageIds(scenario, sourceGroupId) {
  const normalizedSourceGroupId = String(sourceGroupId || '').trim();
  if (!normalizedSourceGroupId) return new Set();

  const sets = Array.isArray(scenario?.splitTransactionSets)
    ? scenario.splitTransactionSets
    : [];
  const sourceSet = sets.find(
    (set) => String(set?.id || '').trim() === normalizedSourceGroupId
  ) || null;
  const rootGroupId = String(
    sourceSet?.seriesRootId || normalizedSourceGroupId
  ).trim();
  const groupIds = new Set([normalizedSourceGroupId, rootGroupId]);

  let changed = true;
  while (changed) {
    changed = false;
    sets.forEach((set) => {
      const id = String(set?.id || '').trim();
      const root = String(set?.seriesRootId || '').trim();
      const supersedes = String(set?.supersedesTransactionGroupId || '').trim();
      if (
        !id ||
        !(
          groupIds.has(id) ||
          (root && groupIds.has(root)) ||
          (supersedes && groupIds.has(supersedes))
        )
      ) {
        return;
      }
      for (const candidate of [id, root, supersedes]) {
        if (candidate && !groupIds.has(candidate)) {
          groupIds.add(candidate);
          changed = true;
        }
      }
    });
  }
  return groupIds;
}

function boundRecurringRuleBefore(rule, boundary, timestamp) {
  const segmentStart = normalizeDate(ruleStartDate(rule), 'rule startDate');
  if (segmentStart >= boundary) return null;

  const currentEnd = rule?.activeTo || rule?.recurrence?.endDate || null;
  if (currentEnd && currentEnd < boundary) return rule;
  return applyRulePatch(
    rule,
    {},
    timestamp,
    { endDate: addDays(boundary, -1) }
  );
}

function boundSplitSetBefore(set, boundary, timestamp) {
  const segmentStart = normalizeDate(
    set?.activeFrom || set?.recurrence?.startDate || set?.effectiveDate,
    'split set startDate'
  );
  if (segmentStart >= boundary) return null;

  const currentEnd = set?.activeTo || set?.recurrence?.endDate || null;
  if (currentEnd && currentEnd < boundary) return set;
  const endDate = addDays(boundary, -1);
  return {
    ...clonePlain(set),
    recurrence: set?.recurrence
      ? { ...clonePlain(set.recurrence), endDate }
      : set?.recurrence,
    components: (set?.components || []).map((component) => ({
      ...clonePlain(component),
      recurrence: component?.recurrence
        ? { ...clonePlain(component.recurrence), endDate }
        : component?.recurrence
    })),
    activeTo: endDate,
    updatedAt: timestamp
  };
}

async function runCommand(scenarioId, reason, mutate) {
  const timestamp = new Date().toISOString();
  let metadata = {};
  const data = await DataStore.transaction(async (appData) => {
    const scenario = findScenarioOrThrow(appData, scenarioId);
    const beforeVirtualChange = scenario.virtualBudgetAllocations?.length ? clonePlain(scenario) : null;
    metadata = (await mutate(scenario, timestamp)) || {};
    if (beforeVirtualChange) refreshVirtualBudgetLinks(scenario, beforeVirtualChange);
    markProjectionStale(scenario, reason, timestamp);
    return appData;
  });
  dispatchPlanChanged(scenarioId);

  const scenario = findScenarioOrThrow(data, scenarioId);
  const occurrence = metadata.occurrenceKey
    ? scenario.transactionOccurrences.find(
      (candidate) => candidate.occurrenceKey === metadata.occurrenceKey
    ) || null
    : null;
  return {
    data,
    scenario,
    ...(occurrence ? { occurrence } : {}),
    ...metadata
  };
}

export async function updateOccurrenceOnly(
  scenarioId,
  occurrenceKey,
  updates = {}
) {
  return runCommand(
    scenarioId,
    'Occurrence plan changed',
    (scenario, timestamp) => {
      const { occurrence, storedOccurrence } = resolveOccurrenceOrThrow(
        scenario,
        occurrenceKey
      );
      if (occurrence.status === 'actual') {
        throw new OccurrenceCommandError(
          'invalid-status-transition',
          'Actual history can only be changed through markActual.'
        );
      }
      const patch = normalizeOccurrencePlanPatch(updates);
      if (
        markerContainsDate(scenario, occurrence.scheduledDate) &&
        (storedOccurrence?.baselineAmount === null ||
          storedOccurrence?.baselineAmount === undefined)
      ) {
        patch.baselineAmount = storedOccurrence ? occurrence.plannedAmount : 0;
        Object.assign(patch, snapshotBaselineMetadata(occurrence));
      }
      if (!hasOwn(patch, 'status')) patch.status = occurrence.status;
      patch.isOverride = true;
      upsertOccurrence(scenario, occurrence, patch, timestamp, { isOverride: true });
      return { occurrenceKey };
    }
  );
}

export async function updateActualOccurrence(
  scenarioId,
  occurrenceKey,
  updates = {}
) {
  return runCommand(
    scenarioId,
    'Actual occurrence changed',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      if (statusName(occurrence) !== 'actual') {
        throw new OccurrenceCommandError(
          'actual-occurrence-required',
          'Only an actual occurrence can be changed through updateActualOccurrence.'
        );
      }

      const planUpdates = { ...clonePlain(updates) };
      delete planUpdates.actualAmount;
      delete planUpdates.actualDate;
      delete planUpdates.paymentComplete;
      delete planUpdates.status;
      const patch = normalizeOccurrencePlanPatch(planUpdates);
      if (hasOwn(planUpdates, 'plannedAmount')) {
        patch.plannedAmount = absoluteAmount(
          planUpdates.plannedAmount,
          'plannedAmount'
        );
      } else patch.plannedAmount = absoluteAmount(occurrence.plannedAmount, 'plannedAmount');
      const lineItems = hasOwn(patch, 'lineItems')
        ? patch.lineItems
        : clonePlain(occurrence.lineItems || []);
      patch.actualAmount = lineItems.length
        ? lineItemsTotal(lineItems)
        : hasOwn(updates, 'actualAmount')
          ? absoluteAmount(updates.actualAmount, 'actualAmount')
          : absoluteAmount(occurrence.actualAmount, 'actualAmount');
      patch.actualDate = hasOwn(updates, 'actualDate')
        ? normalizeDate(updates.actualDate, 'actualDate')
        : normalizeDate(
          occurrence.actualDate || occurrence.effectiveDate || occurrence.scheduledDate,
          'actualDate'
        );
      patch.status = 'actual';
      if (hasOwn(updates, 'paymentComplete')) patch.paymentComplete = completionValue(updates.paymentComplete);
      patch.actualSnapshotVersion = 1;
      patch.isOverride = true;
      upsertOccurrence(scenario, occurrence, patch, timestamp, { isOverride: true });
      return { occurrenceKey };
    }
  );
}

export async function restoreActualToPlanned(
  scenarioId,
  occurrenceKey,
  updates = {}
) {
  return runCommand(
    scenarioId,
    'Actual occurrence restored to planned',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      if (statusName(occurrence) !== 'actual') {
        throw new OccurrenceCommandError(
          'actual-occurrence-required',
          'Only an actual occurrence can be restored to planned.'
        );
      }

      const patch = normalizeOccurrencePlanPatch({
        ...clonePlain(updates),
        ...(!hasOwn(updates,'lineItems')&&occurrence.plannedLineItems?.length?{lineItems:clonePlain(occurrence.plannedLineItems)}:{}),
        status: 'planned'
      });
      const requestedPlan = Number(patch.plannedAmount || 0);
      const existingPlan = Math.abs(Number(occurrence.plannedAmount || 0));
      const actualAmount = Math.abs(Number(occurrence.actualAmount || 0));
      if (requestedPlan <= 0) {
        patch.plannedAmount = existingPlan > 0 ? existingPlan : actualAmount;
      }
      patch.actualAmount = null;
      patch.paymentComplete = null;
      patch.actualDate = null;
      patch.actualSnapshotVersion = null;
      if (!markerContainsDate(scenario, occurrence.scheduledDate)) {
        patch.baselineAmount = null;
        patch.baselinePrimaryAccountId = null;
        patch.baselineSecondaryAccountId = null;
        patch.baselineTransactionTypeId = null;
        patch.baselineSnapshotVersion = null;
      }
      patch.status = 'planned';
      patch.isOverride = true;
      upsertOccurrence(scenario, occurrence, patch, timestamp, { isOverride: true });
      return { occurrenceKey };
    }
  );
}

export async function updateRecurringRuleAfterActual(
  scenarioId,
  occurrenceKey,
  updates = {}
) {
  return runCommand(
    scenarioId,
    'Future recurring rule changed after actual occurrence',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      if (statusName(occurrence) !== 'actual') {
        throw new OccurrenceCommandError(
          'actual-occurrence-required',
          'Future repeat changes from this command require an actual occurrence.'
        );
      }

      const linkedRule = (scenario.transactions || []).find(
        (transaction) => Number(transaction?.id) === Number(occurrence.sourceTransactionId)
      ) || null;
      const promotedRule = (scenario.transactions || []).find(
        (transaction) =>
          String(transaction?.promotedFromOccurrenceKey || '') === String(occurrenceKey)
      ) || null;
      const sourceRule = promotedRule || linkedRule;
      if (!sourceRule || !isRecurringRule(sourceRule)) {
        throw new OccurrenceCommandError(
          'recurring-rule-required',
          'No future recurring rule is linked to this actual occurrence.'
        );
      }

      const boundary = promotedRule
        ? normalizeDate(ruleStartDate(sourceRule), 'rule startDate')
        : nextRecurrenceDate(sourceRule.recurrence, occurrence.scheduledDate);
      if (!boundary) {
        throw new OccurrenceCommandError(
          'future-recurrence-required',
          'No future occurrence is available for the repeat change.'
        );
      }
      const role = normalizeRole(sourceRule.transactionGroupRole);
      const plannedOccurrence = {
        ...clonePlain(occurrence),
        sourceTransactionId: sourceRule.id,
        occurrenceKey: createLinkedOccurrenceKey(sourceRule.id, boundary, role),
        scheduledDate: boundary,
        plannedDate: null,
        actualDate: null,
        actualAmount: null,
        status: 'planned',
        transactionGroupId: sourceRule.transactionGroupId ?? null,
        transactionGroupRole: role || null
      };
      const result = splitSeriesAtOccurrence(
        scenario,
        plannedOccurrence,
        updates,
        timestamp
      );
      return {
        occurrenceKey,
        affectedOccurrenceKeys: [occurrenceKey, result.occurrenceKey],
        createdTransactionIds: result.createdTransactionIds
      };
    }
  );
}

export async function updateThisAndFuture(
  scenarioId,
  occurrenceKey,
  updates = {},
  _options = {}
) {
  return runCommand(
    scenarioId,
    'Recurring series changed from an occurrence forward',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      const result = splitSeriesAtOccurrence(
        scenario,
        occurrence,
        updates,
        timestamp
      );
      return {
        occurrenceKey: result.occurrenceKey,
        affectedOccurrenceKeys: [occurrenceKey, result.occurrenceKey],
        createdTransactionIds: result.createdTransactionIds
      };
    }
  );
}

export async function updateEntireSeries(
  scenarioId,
  occurrenceKey,
  updates = {},
  _options = {}
) {
  return runCommand(
    scenarioId,
    'Current and future recurring series segments changed',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      const boundary = occurrence.scheduledDate;
      const result = splitSeriesAtOccurrence(
        scenario,
        occurrence,
        updates,
        timestamp
      );
      applyChangesToFutureSegments(
        scenario,
        result.seriesRootId,
        boundary,
        normalizeRuleUpdates(updates),
        result.createdTransactionIds,
        timestamp,
        occurrence.transactionGroupRole
      );
      return {
        occurrenceKey: result.occurrenceKey,
        affectedOccurrenceKeys: [occurrenceKey, result.occurrenceKey],
        createdTransactionIds: result.createdTransactionIds
      };
    }
  );
}

function detachRuleOccurrences(scenario, sourceRuleById, timestamp, boundary = null, discardKey = null) {
  const removedOccurrenceKeys = [];
  const preservedHistory = [];
  scenario.transactionOccurrences = (
    scenario.transactionOccurrences || []
  ).flatMap((storedOccurrence) => {
    const remove = (
      sourceRuleById.has(Number(storedOccurrence?.sourceTransactionId)) &&
      (!boundary || storedOccurrence?.scheduledDate >= boundary)
    );
    if (!remove) return [storedOccurrence];

    if (hasProtectedOccurrenceEvidence(storedOccurrence) && storedOccurrence.occurrenceKey !== discardKey) {
      const preserved = convertSeriesHistoryToManual(
        storedOccurrence,
        sourceRuleById.get(Number(storedOccurrence?.sourceTransactionId)),
        timestamp
      );
      preservedHistory.push({
        previousOccurrenceKey: storedOccurrence?.occurrenceKey,
        occurrenceKey: preserved.occurrenceKey,
        scheduledDate: preserved.scheduledDate,
        status: preserved.status
      });
      return [preserved];
    }
    removedOccurrenceKeys.push(storedOccurrence?.occurrenceKey);
    return [];
  });

  return { removedOccurrenceKeys, preservedHistory };
}

// Delete only the selected revision. A later salary or loan revision may share
// its series root, and a split must be removed with all its destinations.
export async function deleteRecurringRulePermanently(scenarioId, ruleId) {
  return runCommand(scenarioId, 'Recurring rule deleted permanently', (scenario, timestamp) => {
    const rules = scenario.transactions || [];
    const selected = rules.find((rule) => Number(rule.id) === Number(ruleId));
    if (!selected || !isRecurringRule(selected)) {
      throw new OccurrenceCommandError('recurring-rule-required', 'Select an existing recurring rule.');
    }
    const groupId = String(selected.transactionGroupId || '').trim();
    const targets = groupId
      ? rules.filter((rule) => String(rule.transactionGroupId || '').trim() === groupId)
      : [selected];
    const byId = new Map(targets.map((rule) => [Number(rule.id), rule]));
    const history = detachRuleOccurrences(scenario, byId, timestamp);
    scenario.transactions = rules.filter((rule) => !byId.has(Number(rule.id)));
    for (const rule of scenario.transactions) {
      const predecessor = byId.get(Number(rule.supersedesTransactionId));
      if (predecessor) rule.supersedesTransactionId = predecessor.supersedesTransactionId ?? null;
    }
    if (groupId) {
      scenario.splitTransactionSets = (scenario.splitTransactionSets || [])
        .filter((set) => String(set.id).trim() !== groupId);
    }
    return { removedTransactionIds: [...byId.keys()], ...history };
  });
}

export async function endSeries(
  scenarioId,
  occurrenceKey,
  { discardSkippedBoundary = false } = {}
) {
  return runCommand(
    scenarioId,
    'Recurring series ended',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      const sourceRule = (scenario.transactions || []).find(
        (rule) => Number(rule?.id) === Number(occurrence?.sourceTransactionId)
      ) || null;
      if (!sourceRule || !isRecurringRule(sourceRule)) {
        throw new OccurrenceCommandError(
          'recurring-rule-required',
          'End Series requires an occurrence generated by a recurring rule.'
        );
      }
      const canDiscardSkippedBoundary = (
        discardSkippedBoundary && occurrence.status === 'skipped'
      );
      if (occurrence.status !== 'planned' && !canDiscardSkippedBoundary) {
        throw new OccurrenceCommandError(
          'actual-history-protected',
          'End Series must start from an unresolved planned occurrence.'
        );
      }

      const boundary = normalizeDate(
        occurrence.scheduledDate,
        'scheduledDate'
      );
      const sourceGroupId = String(sourceRule?.transactionGroupId || '').trim();
      const affectedGroupIds = sourceGroupId
        ? collectSplitGroupLineageIds(scenario, sourceGroupId)
        : new Set();
      const rootId = Number(sourceRule?.seriesRootId || sourceRule?.id);
      const affectedRules = (scenario.transactions || []).filter((rule) => {
        if (sourceGroupId) {
          return affectedGroupIds.has(
            String(rule?.transactionGroupId || '').trim()
          );
        }
        return Number(rule?.seriesRootId || rule?.id) === rootId;
      });
      const affectedSourceIds = new Set(
        affectedRules.map((rule) => Number(rule?.id))
      );

      const sourceRuleById = new Map(
        affectedRules.map((rule) => [Number(rule?.id), rule])
      );

      const removedTransactionIds = [];
      scenario.transactions = (scenario.transactions || []).flatMap((rule) => {
        if (!affectedSourceIds.has(Number(rule?.id))) return [rule];
        const bounded = boundRecurringRuleBefore(rule, boundary, timestamp);
        if (!bounded) {
          removedTransactionIds.push(Number(rule.id));
          return [];
        }
        return [bounded];
      });

      const removedTransactionGroupIds = [];
      if (sourceGroupId) {
        scenario.splitTransactionSets = (
          scenario.splitTransactionSets || []
        ).flatMap((set) => {
          const groupId = String(set?.id || '').trim();
          if (!affectedGroupIds.has(groupId)) return [set];
          const bounded = boundSplitSetBefore(set, boundary, timestamp);
          if (!bounded) {
            removedTransactionGroupIds.push(groupId);
            return [];
          }
          return [bounded];
        });
      }

      const { removedOccurrenceKeys, preservedHistory } = detachRuleOccurrences(
        scenario, sourceRuleById, timestamp, boundary, canDiscardSkippedBoundary ? occurrenceKey : null
      );

      return {
        occurrenceKey,
        boundary,
        endedOn: addDays(boundary, -1),
        affectedTransactionIds: [...affectedSourceIds],
        affectedTransactionGroupIds: [...affectedGroupIds],
        removedTransactionIds,
        removedTransactionGroupIds,
        removedOccurrenceKeys,
        preservedHistory
      };
    }
  );
}

export async function deleteOccurrencePermanently(scenarioId, occurrenceKey) {
  return runCommand(
    scenarioId,
    'Transaction deleted permanently',
    (scenario) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      if (occurrence.status === 'actual') {
        throw new OccurrenceCommandError(
          'actual-history-protected',
          'Undo Actual before permanently deleting this transaction.'
        );
      }
      if (markerContainsDate(scenario, occurrence.scheduledDate)) {
        throw new OccurrenceCommandError(
          'baseline-history-protected',
          'This transaction belongs to frozen history. Unfreeze its period before deleting it.'
        );
      }

      const sourceRule = (scenario.transactions || []).find(
        (rule) => Number(rule?.id) === Number(occurrence?.sourceTransactionId)
      ) || null;
      if (sourceRule && isRecurringRule(sourceRule)) {
        throw new OccurrenceCommandError(
          'recurring-delete-scope-required',
          'Use Delete this and future occurrences for a recurring transaction.'
        );
      }

      if (!sourceRule) {
        scenario.transactionOccurrences = (scenario.transactionOccurrences || [])
          .filter((candidate) => candidate?.occurrenceKey !== occurrenceKey);
        return {
          occurrenceKey,
          removedOccurrenceKeys: [occurrenceKey],
          removedTransactionIds: []
        };
      }

      const sourceGroupId = String(sourceRule?.transactionGroupId || '').trim();
      const affectedRules = sourceGroupId
        ? (scenario.transactions || []).filter(
          (rule) => String(rule?.transactionGroupId || '').trim() === sourceGroupId
        )
        : [sourceRule];
      const affectedSourceIds = new Set(
        affectedRules.map((rule) => Number(rule?.id))
      );
      const protectedActual = (scenario.transactionOccurrences || []).find(
        (candidate) => (
          affectedSourceIds.has(Number(candidate?.sourceTransactionId)) &&
          statusName(candidate) === 'actual'
        )
      );
      if (protectedActual) {
        throw new OccurrenceCommandError(
          'actual-history-protected',
          'Undo Actual before permanently deleting this transaction.'
        );
      }

      const removedOccurrenceKeys = (scenario.transactionOccurrences || [])
        .filter((candidate) => affectedSourceIds.has(Number(candidate?.sourceTransactionId)))
        .map((candidate) => candidate?.occurrenceKey)
        .filter(Boolean);
      scenario.transactionOccurrences = (scenario.transactionOccurrences || [])
        .filter((candidate) => !affectedSourceIds.has(Number(candidate?.sourceTransactionId)));
      scenario.transactions = (scenario.transactions || [])
        .filter((rule) => !affectedSourceIds.has(Number(rule?.id)));
      if (sourceGroupId) {
        scenario.splitTransactionSets = (scenario.splitTransactionSets || [])
          .filter((set) => String(set?.id || '').trim() !== sourceGroupId);
      }

      return {
        occurrenceKey,
        removedOccurrenceKeys,
        removedTransactionIds: [...affectedSourceIds],
        removedTransactionGroupIds: sourceGroupId ? [sourceGroupId] : []
      };
    }
  );
}

export async function updateSplitSeries(
  scenarioId,
  occurrenceKey,
  {
    scope = 'future',
    setUpdates = {},
    componentUpdates = [],
    replacementComponents = null
  } = {}
) {
  const normalizedScope = String(scope || '').trim().toLowerCase();
  if (normalizedScope !== 'future' && normalizedScope !== 'series') {
    throw new OccurrenceCommandError(
      'invalid-series-scope',
      'Split series scope must be future or series.'
    );
  }
  const normalizedSetUpdates = normalizeSplitSetUpdates(setUpdates);
  const hasReplacementComponents = Array.isArray(replacementComponents);
  const updatesByRole = hasReplacementComponents
    ? new Map(normalizeReplacementSplitComponents(replacementComponents).map((component) => [
      component.role,
      normalizeRuleUpdates({
        amount: component.amount,
        secondaryAccountId: component.accountId,
        transactionTypeId: component.transactionTypeId,
        description: component.description,
        periodicChange: component.periodicChange,
        recurrence: component.recurrence
      })
    ]))
    : normalizeSplitComponentUpdates(componentUpdates);

  return runCommand(
    scenarioId,
    normalizedScope === 'series'
      ? 'Entire recurring split series changed'
      : 'Recurring split series changed from an occurrence forward',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      const sourceRule = (scenario.transactions || []).find(
        (rule) => Number(rule?.id) === Number(occurrence?.sourceTransactionId)
      ) || null;
      const sourceGroupId = String(sourceRule?.transactionGroupId || '').trim();
      if (!sourceGroupId || !sourceRule || !isRecurringRule(sourceRule)) {
        throw new OccurrenceCommandError(
          'recurring-split-required',
          'updateSplitSeries requires a planned recurring split occurrence.'
        );
      }
      if (occurrence.status !== 'planned') {
        throw new OccurrenceCommandError(
          'actual-history-protected',
          'Split series edits can only start from an unresolved planned occurrence.'
        );
      }
      const sourceSet = (scenario.splitTransactionSets || []).find(
        (set) => String(set?.id || '').trim() === sourceGroupId
      );
      if (!sourceSet) {
        throw new OccurrenceCommandError(
          'split-set-not-found',
          `Split transaction set ${sourceGroupId} was not found.`
        );
      }

      const targetRole = normalizeRole(occurrence.transactionGroupRole);
      const targetRoleUpdates = updatesByRole.get(targetRole) || {};
      const boundaryUpdates = {
        ...targetRoleUpdates,
        ...(hasOwn(normalizedSetUpdates, 'payingAccountId')
          ? { primaryAccountId: normalizedSetUpdates.payingAccountId }
          : {}),
        ...(hasOwn(normalizedSetUpdates, 'recurrence')
          ? { recurrence: normalizedSetUpdates.recurrence }
          : {}),
        ...(hasOwn(normalizedSetUpdates, 'tags')
          ? { tags: normalizedSetUpdates.tags }
          : {})
      };
      const result = splitSeriesAtOccurrence(
        scenario,
        occurrence,
        boundaryUpdates,
        timestamp
      );
      const replacementKey = parseLinkedOccurrenceKey(result.occurrenceKey);
      const replacementRule = (scenario.transactions || []).find(
        (rule) =>
          Number(rule?.id) === Number(replacementKey?.sourceTransactionId)
      ) || null;
      const replacementGroupId = String(
        replacementRule?.transactionGroupId || ''
      ).trim();
      if (!replacementGroupId) {
        throw new OccurrenceCommandError(
          'split-set-not-found',
          'The replacement split transaction set could not be resolved.'
        );
      }

      const replacementSet = (scenario.splitTransactionSets || []).find(
        (set) => String(set?.id || '').trim() === replacementGroupId
      ) || null;
      const availableRoles = new Set(
        (replacementSet?.components || []).map((component) =>
          normalizeRole(component?.role)
        )
      );
      const missingRoles = [...updatesByRole.keys()].filter(
        (role) => !availableRoles.has(role)
      );
      if (missingRoles.length && !hasReplacementComponents) {
        throw new OccurrenceCommandError(
          'split-component-not-found',
          `Split component role${missingRoles.length === 1 ? '' : 's'} ` +
          `${missingRoles.join(', ')} were not found.`,
          { roles: missingRoles }
        );
      }

      const affectedGroupIds = new Set([replacementGroupId]);
      if (normalizedScope === 'series') {
        (scenario.transactions || []).forEach((rule) => {
          const rootId = Number(rule?.seriesRootId || rule?.id);
          const startDate = ruleStartDate(rule);
          const groupId = String(rule?.transactionGroupId || '').trim();
          if (
            rootId === Number(result.seriesRootId) &&
            startDate &&
            startDate >= occurrence.scheduledDate &&
            groupId
          ) {
            affectedGroupIds.add(groupId);
          }
        });
      }

      if (hasReplacementComponents) {
        replaceSplitComponentsInGroups(
          scenario,
          affectedGroupIds,
          replacementComponents,
          normalizedSetUpdates,
          timestamp
        );
      } else {
        applySplitUpdatesToGroups(
          scenario,
          affectedGroupIds,
          updatesByRole,
          normalizedSetUpdates,
          timestamp
        );
      }
      return {
        occurrenceKey: result.occurrenceKey,
        affectedOccurrenceKeys: [occurrenceKey, result.occurrenceKey],
        affectedTransactionGroupIds: [...affectedGroupIds],
        createdTransactionIds: result.createdTransactionIds,
        scope: normalizedScope
      };
    }
  );
}

export async function markActual(
  scenarioId,
  occurrenceKey,
  {
    actualAmount,
    actualDate,
    lineItems = null,
    paymentComplete = true
  } = {}
) {
  return runCommand(
    scenarioId,
    'Occurrence marked actual',
    (scenario, timestamp) => {
      let target = resolveOccurrenceOrThrow(scenario, occurrenceKey).occurrence;
      completionValue(paymentComplete);
      if (target.status === 'skipped') {
        throw new OccurrenceCommandError(
          'invalid-status-transition',
          'A skipped occurrence must be restored before it can be marked actual.'
        );
      }
      const resolvedLineItems = lineItems === null
        ? clonePlain(target.status !== 'actual' && !paymentComplete ? [] : target.lineItems || [])
        : normalizeLineItems(lineItems, actualDate || target.scheduledDate);
      if (!paymentComplete && !resolvedLineItems.length && (actualAmount == null || actualAmount === '')) {
        throw new OccurrenceCommandError('actual-amount-required', 'Enter the amount paid for an open payment.');
      }

      const resolvedActualAmount =
        resolvedLineItems.length
          ? lineItemsTotal(resolvedLineItems)
          : actualAmount === null || actualAmount === undefined || actualAmount === ''
          ? absoluteAmount(target.status === 'actual' ? target.actualAmount : target.plannedAmount, 'actualAmount')
          : absoluteAmount(actualAmount, 'actualAmount');
      const resolvedActualDate = actualDate
        ? normalizeDate(actualDate, 'actualDate')
        : (target.status === 'actual' ? target.actualDate || target.scheduledDate : target.plannedDate || target.scheduledDate);
      const hasCapturedBaseline =
        Number(target.baselineSnapshotVersion) === 1 ||
        target.baselineState === 'stored';
      const baselineAmount = hasCapturedBaseline
        ? absoluteAmount(target.baselineAmount, 'baselineAmount')
        : target.isUnplannedActual
          ? 0
          : absoluteAmount(target.plannedAmount, 'plannedAmount');

      upsertOccurrence(
        scenario,
        target,
        {
          ...snapshotOccurrenceMetadata(target),
          ...snapshotBaselineMetadata(target),
          plannedAmount: absoluteAmount(target.plannedAmount, 'plannedAmount'),
          baselineAmount,
          actualAmount: resolvedActualAmount,
          paymentComplete,
          ...(target.status !== 'actual' && target.lineItems?.length
            ? { plannedLineItems: clonePlain(target.lineItems) } : {}),
          lineItems: resolvedLineItems,
          actualDate: resolvedActualDate,
          status: 'actual',
          isOverride: true
        },
        timestamp,
        { isOverride: true }
      );
      return { occurrenceKey, baselineCaptured: true };
    }
  );
}

// One serialized commit: source-row decisions and occurrence updates succeed together.
export async function applyStatementDecisions(scenarioId, importId, decisions) {
  return runCommand(scenarioId, 'Statement reconciled', (scenario, timestamp) => {
    const batch=scenario.statementImports?.find(b=>b.id===importId);
    if(!batch)throw new Error('Statement import not found.');
    if(!Array.isArray(decisions)||!decisions.length)throw new Error('Select rows to apply.');
    const parsed=parseStatement(batch.rawCsv);
    if(parsed.balanceIssues.length)throw new Error('Resolve statement balance errors before applying.');
    const seen=appliedStatementFingerprints(scenario),indices=new Set(),targets=new Map(),created=new Map(),promotions=new Map(),changes=[];
    for(const decision of decisions){
      const entry=parsed.entries[decision.index],period=validateStatementPeriod(decision.period);
      const transactionWindow=validateStatementPeriod(decision.transactionWindow||period);
      if(!entry||!Number.isInteger(decision.index)||indices.has(decision.index))throw new Error('Invalid or repeated source row.');
      indices.add(decision.index);
      if(!inStatementPeriod(entry.postingDate,transactionWindow))throw new Error('The statement row is outside the selected transaction timeframe.');
      if(entry.insufficientFunds)throw new Error('Insufficient-funds entries cannot be reconciled as payments.');
      if(batch.decisions[decision.index])throw new Error('This row has already been reviewed.');
      if(!['ignore','match','create','createPlan','existing','line'].includes(decision.action))throw new Error('Choose a reconciliation action.');
      if(decision.action!=='ignore'&&(!entry.monetary||seen.has(entry.fingerprint)))throw new Error('This row is non-monetary or already reconciled.');
      let occurrenceKey=null,before=null;
      if(decision.action!=='ignore'){
        const movement=validateMovement(scenario,{primaryAccountId:decision.primaryAccountId,secondaryAccountId:decision.secondaryAccountId,transactionTypeId:entry.amountCents>0?1:2});
        const pair=JSON.stringify([[movement.primaryAccountId,movement.secondaryAccountId].sort((a,b)=>a-b),period.startDate,period.endDate]);
        let target=null;
        if(decision.occurrenceKey)target=resolveOccurrenceOrThrow(scenario,decision.occurrenceKey).occurrence;
        else if(decision.action==='line'){
          if(created.has(pair))target=resolveOccurrenceOrThrow(scenario,created.get(pair)).occurrence;
          else{
            const candidates=statementTargetCandidates(resolveScenarioOccurrences({scenario,startDate:period.startDate,endDate:period.endDate}).occurrences,{...movement,period,action:'line'});
            if(candidates.length>1)throw new Error('Multiple transactions match this account pair and period. Choose a target.');
            target=candidates[0]||null;
          }
        }else if(['create','createPlan'].includes(decision.action)&&created.has(pair))target=resolveOccurrenceOrThrow(scenario,created.get(pair)).occurrence;
        if(['create','createPlan'].includes(decision.action)&&!created.has(pair)){
          const existing=statementPairOccurrences(resolveScenarioOccurrences({scenario,startDate:period.startDate,endDate:period.endDate}).occurrences,{...movement,period});
          if(existing.length)throw new Error('A transaction already exists between these accounts in this budget period. Match it instead of creating a duplicate.');
        }
        if(!target&&!['line','create','createPlan'].includes(decision.action))throw new Error('Select a transaction in the chosen period.');
        if(!target&&statementPairOccurrences(resolveScenarioOccurrences({scenario,startDate:period.startDate,endDate:period.endDate}).occurrences,{...movement,period}).length)throw new Error('A transaction already exists for this account pair, but requires separate review. Do not create a duplicate.');
        if(!target){
          const id=allocateNextId(scenario.transactionOccurrences);
          target={id,occurrenceKey:`occurrence:${id}`,sourceTransactionId:null,scheduledDate:period.startDate,plannedDate:null,actualDate:null,status:'planned',origin:'manual',...movement,description:scenario.accounts.find(a=>Number(a.id)===Number(movement.secondaryAccountId))?.name||entry.description,plannedAmount:0,baselineAmount:0,actualAmount:null,lineItems:[],tags:[],isOverride:true,createdAt:timestamp,updatedAt:timestamp};
          scenario.transactionOccurrences.push(target);created.set(pair,target.occurrenceKey);
        }
        if(!statementAccountPairMatches(target,movement.primaryAccountId,movement.secondaryAccountId))throw new Error('The selected transaction has a different account pair.');
        if(!inStatementPeriod(target.scheduledDate,period))throw new Error('The selected transaction is outside the selected period.');
        if(markerContainsDate(scenario,target.scheduledDate))throw new Error('Reopen the closed period before applying this row.');
        if(target.transactionGroupId||target.status==='skipped'||target.baselineFrozen||markerContainsDate(scenario,target.scheduledDate))throw new Error('Split, skipped or closed-period items require separate review.');
        const lineAction=['line','create','createPlan'].includes(decision.action);
        const priorMode=targets.get(target.occurrenceKey);
        if(priorMode&&(!lineAction||priorMode!=='line'))throw new Error('Two source rows cannot close or link the same occurrence.');
        targets.set(target.occurrenceKey,lineAction?'line':'single');
        before={status:target.status,plannedAmount:target.plannedAmount,actualAmount:target.actualAmount??null,actualDate:target.actualDate??null,...(target.paymentComplete == null ? {} : { paymentComplete: target.paymentComplete }),lineItems:clonePlain(target.lineItems||[]),plannedLineItems:clonePlain(target.plannedLineItems||[])};
        const plannedLineItems=clonePlain(target.status==='planned'&&target.lineItems?.length?target.lineItems:target.plannedLineItems||[]);
        // Auto-created/auto-resolved groups are checked within this serialized command.
        if(!priorMode&&decision.occurrenceKey){
          if(decision.expectedAmount!==target.plannedAmount)throw new Error('The plan changed since review. Refresh the statement.');
          if((lineAction||decision.expectedActualAmount!==undefined)&&Number(decision.expectedActualAmount??0)!==Number(target.actualAmount??0))throw new Error('The actual changed since review. Refresh the statement.');
        }
        if(lineAction){
          const items=clonePlain(target.status==='actual'?target.lineItems||[]:[]);
          if(!items.length&&target.status==='actual'&&Number(target.actualAmount)>0)items.push({id:`prior:${target.occurrenceKey}`,date:target.actualDate,description:'Previously recorded actual',amount:Number(target.actualAmount)});
          items.push({id:`statement:${batch.id}:${entry.index}`,date:entry.postingDate,description:entry.originalDescription||entry.description,amount:Math.abs(entry.amountCents)/100});
          const normalized=normalizeLineItems(items,entry.postingDate);
          upsertOccurrence(scenario,target,{...snapshotOccurrenceMetadata(target),...snapshotBaselineMetadata(target),lineItems:normalized,plannedLineItems,baselineAmount:target.baselineAmount??target.plannedAmount,plannedAmount:target.plannedAmount,actualAmount:lineItemsTotal(normalized),actualDate:normalized.map(i=>i.date).filter(Boolean).sort().at(-1)||entry.postingDate,status:'actual',isOverride:true},timestamp,{isOverride:true});
        }else if(decision.action==='existing'){
          if(target.status!=='actual'||signedOccurrenceAmount(target,movement.primaryAccountId)!==entry.amountCents||target.actualDate!==entry.postingDate)throw new Error('Existing actual must have the same amount and posting date.');
        }else{
          const openPayment = target.status === 'actual' && target.paymentComplete === false;
          let paidLines = clonePlain(target.status === 'actual' ? target.lineItems || [] : []);
          if (openPayment) {
            if (!paidLines.length && Number(target.actualAmount) > 0) paidLines.push({ id: `prior:${target.occurrenceKey}`, date: target.actualDate, description: 'Previously recorded actual', amount: Number(target.actualAmount) });
            paidLines.push({ id: `statement:${batch.id}:${entry.index}`, date: entry.postingDate, description: entry.originalDescription || entry.description, amount: Math.abs(entry.amountCents) / 100 });
            paidLines = normalizeLineItems(paidLines, entry.postingDate);
          } else if(target.status==='actual'&&target.lineItems?.length&&Math.round(Number(target.actualAmount)*100)!==Math.abs(entry.amountCents))throw new Error('This transaction already contains line items. Use Add line item or review its existing lines before replacing the total.');
          const paidAmount = openPayment ? lineItemsTotal(paidLines) : Math.abs(entry.amountCents) / 100;
          upsertOccurrence(scenario,target,{...snapshotOccurrenceMetadata(target),...snapshotBaselineMetadata(target),lineItems:paidLines,plannedLineItems,baselineAmount:target.baselineAmount??target.plannedAmount,plannedAmount:target.plannedAmount,actualAmount:paidAmount,actualDate:entry.postingDate,status:'actual',paymentComplete:true,isOverride:true},timestamp,{isOverride:true});
          if(decision.updateFuture){
            const rule=scenario.transactions.find(t=>Number(t.id)===Number(target.sourceTransactionId));
            if(!rule||!isRecurringRule(rule))throw new Error('Updating future planned values requires a recurring payment.');
            const boundary=nextRecurrenceDate(rule.recurrence,target.scheduledDate);
            if(!boundary)throw new Error('No future recurrence is available.');
            splitSeriesAtOccurrence(scenario,{...clonePlain(target),scheduledDate:boundary,occurrenceKey:createLinkedOccurrenceKey(rule.id,boundary,normalizeRole(rule.transactionGroupRole)),status:'planned',actualDate:null,actualAmount:null},{amount:paidAmount},timestamp);
          }
        }
        occurrenceKey=target.occurrenceKey;seen.add(entry.fingerprint);
        if(decision.action==='createPlan'){
          if(!decision.recurrence||recurrenceTypeId(decision.recurrence)===1)throw new Error('Choose a repeat frequency before adding this transaction to the plan.');
          const previous=promotions.get(occurrenceKey);
          if(previous&&JSON.stringify(previous.recurrence)!==JSON.stringify(decision.recurrence))throw new Error('Choose the same repeat pattern for rows creating the same transaction.');
          promotions.set(occurrenceKey,{recurrence:clonePlain(decision.recurrence),periodEnd:period.endDate});
        }
      }
      batch.decisions[decision.index]={action:decision.action,occurrenceKey,primaryAccountId:decision.primaryAccountId??null,secondaryAccountId:decision.secondaryAccountId??null,period,transactionWindow,appliedAt:timestamp,before,updateFuture:Boolean(decision.updateFuture),actualAmount:decision.action==='ignore'?null:Math.abs(entry.amountCents)/100,actualDate:decision.action==='ignore'?null:entry.postingDate};
      if(decision.amountMatching)Object.assign(batch.decisions[decision.index],{amountMatching:normalizeAmountMatching(decision.amountMatching),amountToleranceOverridden:Boolean(decision.amountToleranceOverridden)});
      changes.push({index:decision.index,action:decision.action,occurrenceKey});
    }
    // Promote after summing all approved lines, in this same atomic command.
    for(const [key,options] of promotions){
      const occurrence=resolveOccurrenceOrThrow(scenario,key).occurrence;
      const after=[options.periodEnd,occurrence.actualDate||occurrence.scheduledDate].sort().at(-1);
      const firstOccurrenceDate=nextRecurrenceDate(options.recurrence,after);
      if(!firstOccurrenceDate)throw new Error('The repeat pattern has no occurrence after this budget period.');
      if(scenario.transactions.some(rule=>isRecurringRule(rule)&&statementAccountPairMatches(rule,occurrence.primaryAccountId,occurrence.secondaryAccountId)&&(!rule.activeTo&&!rule.recurrence?.endDate||(rule.activeTo||rule.recurrence?.endDate)>=firstOccurrenceDate)))throw new Error('A recurring plan already exists for these accounts. Create the period transaction without adding another recurring rule.');
      const result=promoteOccurrenceInScenario(scenario,key,{recurrence:options.recurrence,firstOccurrenceDate},timestamp);
      for(const decision of Object.values(batch.decisions))if(decision.occurrenceKey===key&&decision.action==='createPlan')decision.createdTransactionId=result.createdTransactionIds[0];
    }
    return {changes};
  });
}

export async function markSkipped(scenarioId, occurrenceKey) {
  return runCommand(
    scenarioId,
    'Occurrence marked skipped',
    (scenario, timestamp) => {
      const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
      if (occurrence.status === 'actual') {
        throw new OccurrenceCommandError(
          'actual-history-protected',
          'An actual occurrence cannot be marked skipped.'
        );
      }
      upsertOccurrence(
        scenario,
        occurrence,
        {
          ...snapshotBaselineMetadata(occurrence),
          plannedAmount: absoluteAmount(occurrence.plannedAmount, 'plannedAmount'),
          baselineAmount:
            markerContainsDate(scenario, occurrence.scheduledDate) &&
            occurrence.baselineState !== 'stored'
              ? 0
              : absoluteAmount(
                occurrence.baselineAmount ?? occurrence.plannedAmount,
                'baselineAmount'
              ),
          actualAmount: null,
          actualDate: null,
          status: 'skipped',
          isOverride: true
        },
        timestamp,
        { isOverride: true }
      );
      return { occurrenceKey };
    }
  );
}

export async function rescheduleOccurrence(
  scenarioId,
  occurrenceKey,
  plannedDate
) {
  return updateOccurrenceOnly(scenarioId, occurrenceKey, {
    plannedDate: normalizeDate(plannedDate, 'plannedDate', { nullable: true })
  });
}

export async function createManualOccurrence(scenarioId, payload = {}) {
  return runCommand(
    scenarioId,
    'Manual occurrence created',
    (scenario, timestamp) => {
      const status = String(payload.status || 'planned').trim().toLowerCase();
      if (!VALID_STATUSES.has(status) || status === 'skipped') {
        throw new OccurrenceCommandError(
          'invalid-status',
          'A manual occurrence must be created as planned or actual.'
        );
      }
      const scheduledDate = normalizeDate(
        payload.scheduledDate ||
          payload.occurrenceDate ||
          payload.date ||
          payload.plannedDate ||
          payload.actualDate,
        'scheduledDate'
      );
      const movement = validateMovement(scenario, payload);
      if (hasOwn(payload, 'paymentComplete') && status !== 'actual') throw new OccurrenceCommandError('actual-amount-required', 'Payment completion can only be set with recorded actuals.');
      const id = allocateNextId(scenario.transactionOccurrences);
      const occurrenceKey = `occurrence:${id}`;
      const lineItems = normalizeLineItems(payload.lineItems, scheduledDate);
      const itemizedAmount = lineItems.length ? lineItemsTotal(lineItems) : null;
      let baselineAmount = null;
      let plannedAmount;
      let actualAmount = null;
      let actualDate = null;

      if (status === 'actual') {
        plannedAmount = payload.paymentComplete === false ? absoluteAmount(payload.plannedAmount ?? 0, 'plannedAmount') : 0;
        baselineAmount = plannedAmount;
        actualAmount = absoluteAmount(
          itemizedAmount ?? payload.actualAmount ?? payload.amount ?? payload.plannedAmount,
          'actualAmount'
        );
        actualDate = normalizeDate(
          payload.actualDate || scheduledDate,
          'actualDate'
        );
      } else {
        plannedAmount = absoluteAmount(
          itemizedAmount ?? payload.plannedAmount ?? payload.amount,
          'plannedAmount'
        );
        if (markerContainsDate(scenario, scheduledDate)) baselineAmount = 0;
      }

      const record = {
        id,
        sourceTransactionId: null,
        occurrenceKey,
        scheduledDate,
        plannedDate:
          status === 'planned'
            ? normalizeDate(payload.plannedDate, 'plannedDate', { nullable: true })
            : null,
        actualDate,
        baselineAmount,
        plannedAmount,
        actualAmount,
        ...(status === 'actual' && hasOwn(payload, 'paymentComplete') ? { paymentComplete: completionValue(payload.paymentComplete) } : {}),
        status,
        origin: 'manual',
        actualSnapshotVersion: status === 'actual' ? 1 : null,
        baselinePrimaryAccountId:
          baselineAmount === null ? null : movement.primaryAccountId,
        baselineSecondaryAccountId:
          baselineAmount === null ? null : movement.secondaryAccountId,
        baselineTransactionTypeId:
          baselineAmount === null ? null : movement.transactionTypeId,
        baselineSnapshotVersion: baselineAmount === null ? null : 1,
        primaryAccountId: movement.primaryAccountId,
        secondaryAccountId: movement.secondaryAccountId,
        transactionTypeId: movement.transactionTypeId,
        description: String(payload.description || '').trim(),
        lineItems,
        tags: Array.isArray(payload.tags) ? [...payload.tags] : [],
        transactionGroupId: payload.transactionGroupId ?? null,
        transactionGroupRole:
          normalizeRole(payload.transactionGroupRole) || null,
        transactionGroupAccountGroupId: positiveId(
          payload.transactionGroupAccountGroupId,
          'transactionGroupAccountGroupId',
          { nullable: true }
        ),
        capitalAmount: absoluteAmount(
          payload.capitalAmount,
          'capitalAmount',
          { nullable: true }
        ),
        interestAmount: absoluteAmount(
          payload.interestAmount,
          'interestAmount',
          { nullable: true }
        ),
        isOverride: true,
        createdAt: timestamp,
        updatedAt: timestamp
      };
      scenario.transactionOccurrences.push(record);
      return { occurrenceKey };
    }
  );
}

export async function createRecurringRule(scenarioId, payload = {}) {
  return runCommand(
    scenarioId,
    'Recurring transaction created',
    (scenario, timestamp) => {
      const scheduledDate = normalizeDate(
        payload.scheduledDate || payload.plannedDate || payload.date,
        'scheduledDate'
      );
      if (!payload.recurrence || recurrenceTypeId(payload.recurrence) === 1) {
        throw new OccurrenceCommandError(
          'recurring-rule-required',
          'Choose a recurring pattern before creating a recurring transaction.'
        );
      }
      const recurrence = anchorRecurrenceToDate(payload.recurrence, scheduledDate);
      if (
        recurrence.endDate &&
        normalizeDate(recurrence.endDate, 'recurrence.endDate') < scheduledDate
      ) {
        throw new OccurrenceCommandError(
          'invalid-recurrence',
          'The recurrence end date must be on or after the transaction date.'
        );
      }

      const movement = validateMovement(scenario, payload);
      const lineItems = normalizeLineItems(payload.lineItems, scheduledDate);
      const amount = lineItems.length
        ? lineItemsTotal(lineItems)
        : absoluteAmount(payload.plannedAmount ?? payload.amount, 'plannedAmount');
      const id = allocateNextId(scenario.transactions);
      const rule = {
        id,
        seriesRootId: id,
        supersedesTransactionId: null,
        primaryAccountId: movement.primaryAccountId,
        secondaryAccountId: movement.secondaryAccountId,
        transactionTypeId: movement.transactionTypeId,
        amount,
        effectiveDate: scheduledDate,
        activeFrom: scheduledDate,
        activeTo: recurrence.endDate || null,
        description: String(payload.description || '').trim(),
        recurrence,
        periodicChange: clonePlain(payload.periodicChange || null),
        status: { name: 'planned', actualAmount: null, actualDate: null },
        tags: Array.isArray(payload.tags) ? [...payload.tags] : [],
        ...(lineItems.length ? { lineItems } : {}),
        transactionGroupId: null,
        transactionGroupRole: null,
        transactionGroupAccountGroupId: null,
        promotedFromOccurrenceKey: null,
        createdAt: timestamp,
        updatedAt: timestamp
      };
      scenario.transactions.push(rule);
      return {
        transactionId: id,
        occurrenceKey: createLinkedOccurrenceKey(id, scheduledDate, null)
      };
    }
  );
}

function promoteOccurrenceInScenario(scenario, occurrenceKey, {recurrence,firstOccurrenceDate=null,ruleUpdates={}}={}, timestamp) {
  const { occurrence } = resolveOccurrenceOrThrow(scenario, occurrenceKey);
  const sourceTransaction = (scenario.transactions || []).find(
    (transaction) => Number(transaction?.id) === Number(occurrence.sourceTransactionId)
  ) || null;
  if (sourceTransaction && isRecurringRule(sourceTransaction)) {
    throw new OccurrenceCommandError(
      'manual-occurrence-required',
      'An occurrence that already belongs to a recurring rule cannot be promoted again.'
    );
  }
  const existingPromotedRule = (scenario.transactions || []).find(
    (transaction) =>
      String(transaction?.promotedFromOccurrenceKey || '') === String(occurrenceKey)
  );
  if (existingPromotedRule) {
    throw new OccurrenceCommandError(
      'occurrence-already-promoted',
      'This item already has a recurring rule.',
      { transactionId: existingPromotedRule.id }
    );
  }
  if (!recurrence || recurrenceTypeId(recurrence) === 1) {
    throw new OccurrenceCommandError(
      'recurring-rule-required',
      'Choose a recurring pattern before promoting the occurrence.'
    );
  }
  if (occurrence.transactionGroupId) {
    throw new OccurrenceCommandError(
      'split-promotion-not-supported',
      'Promote split movements from the recurring split editor.'
    );
  }

  const afterDate =
    occurrence.actualDate ||
    occurrence.plannedDate ||
    occurrence.scheduledDate;
  const nextDate = firstOccurrenceDate
    ? normalizeDate(firstOccurrenceDate, 'firstOccurrenceDate')
    : nextRecurrenceDate(recurrence, afterDate);
  if (!nextDate || nextDate <= afterDate) {
    throw new OccurrenceCommandError(
      'future-recurrence-required',
      'The recurring rule must start on the next occurrence after the current item.'
    );
  }

  const normalizedRecurrence = {
    ...clonePlain(recurrence),
    startDate: nextDate
  };
  if (
    normalizedRecurrence.endDate &&
    normalizeDate(normalizedRecurrence.endDate, 'recurrence.endDate') < nextDate
  ) {
    throw new OccurrenceCommandError(
      'invalid-recurrence',
      'The recurrence end date must be on or after its first occurrence.'
    );
  }

  const updates = normalizeRuleUpdates(ruleUpdates);
  delete updates.recurrence;
  const id = allocateNextId(scenario.transactions);
  const amount = hasOwn(updates, 'amount')
    ? updates.amount
    : absoluteAmount(
      occurrence.status === 'actual' && occurrence.paymentComplete !== false
        ? occurrence.actualAmount
        : occurrence.plannedAmount,
      'amount'
    );
  const movement = validateMovement(scenario, {
    primaryAccountId: updates.primaryAccountId ?? occurrence.primaryAccountId,
    secondaryAccountId:
      hasOwn(updates, 'secondaryAccountId')
        ? updates.secondaryAccountId
        : occurrence.secondaryAccountId,
    transactionTypeId: updates.transactionTypeId ?? occurrence.transactionTypeId
  });
  const rule = {
    id,
    primaryAccountId: movement.primaryAccountId,
    secondaryAccountId: movement.secondaryAccountId,
    transactionTypeId: movement.transactionTypeId,
    amount,
    effectiveDate: nextDate,
    description:
      hasOwn(updates, 'description')
        ? updates.description
        : String(occurrence.description || '').trim(),
    recurrence: normalizedRecurrence,
    periodicChange:
      hasOwn(updates, 'periodicChange')
        ? clonePlain(updates.periodicChange)
        : clonePlain(occurrence.periodicChange || null),
    status: { name: 'planned', actualAmount: null, actualDate: null },
    tags:
      hasOwn(updates, 'tags')
        ? [...updates.tags]
        : (Array.isArray(occurrence.tags) ? [...occurrence.tags] : []),
    transactionGroupId: null,
    transactionGroupRole: null,
    transactionGroupAccountGroupId: null,
    seriesRootId: id,
    supersedesTransactionId: null,
    activeFrom: nextDate,
    activeTo: normalizedRecurrence.endDate || null,
    promotedFromOccurrenceKey: occurrenceKey,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  scenario.transactions.push(rule);
  return {
    occurrenceKey,
    createdTransactionIds: [id]
  };
}

export async function promoteOccurrenceToRecurring(scenarioId,occurrenceKey,options={}) {
  return runCommand(scenarioId,'Manual occurrence promoted to a recurring rule',
    (scenario,timestamp)=>promoteOccurrenceInScenario(scenario,occurrenceKey,options,timestamp));
}

export async function freezePeriodBaseline(scenarioId, rawPeriod) {
  return runCommand(
    scenarioId,
    'Period baseline frozen',
    (scenario, timestamp) => {
      const result = freezePeriodInScenario(scenario, rawPeriod, timestamp);
      return {
        baselinePeriod: result.period,
        affectedOccurrenceKeys: result.affectedOccurrenceKeys
      };
    }
  );
}

function hasStoredBaselineSnapshot(occurrence) {
  return (
    Number(occurrence?.baselineSnapshotVersion) === 1 ||
    (
      occurrence?.baselineAmount !== null &&
      occurrence?.baselineAmount !== undefined
    )
  );
}

function clearBaselineSnapshotsWhere(
  scenario,
  predicate,
  timestamp
) {
  const affectedOccurrenceKeys = [];

  scenario.transactionOccurrences = (
    scenario.transactionOccurrences || []
  ).flatMap((occurrence) => {
    if (!hasStoredBaselineSnapshot(occurrence) || !predicate(occurrence)) {
      return [occurrence];
    }

    affectedOccurrenceKeys.push(occurrence.occurrenceKey);
    const status = statusName(occurrence);
    const snapshotOnly = (
      status === 'planned' &&
      occurrence?.sourceTransactionId !== null &&
      occurrence?.sourceTransactionId !== undefined &&
      occurrence?.isOverride === false &&
      Number(occurrence?.actualSnapshotVersion || 0) !== 1
    );
    if (snapshotOnly) return [];
    return [{
      ...occurrence,
      baselineAmount: null,
      baselinePrimaryAccountId: null,
      baselineSecondaryAccountId: null,
      baselineTransactionTypeId: null,
      baselineSnapshotVersion: null,
      updatedAt: timestamp
    }];
  });

  return affectedOccurrenceKeys;
}

function clearBaselineSnapshotsForPeriods(
  scenario,
  rawPeriods,
  timestamp
) {
  const periods = (Array.isArray(rawPeriods) ? rawPeriods : [])
    .map((period) => normalizePeriod(period));
  return clearBaselineSnapshotsWhere(scenario, (occurrence) => {
    const belongsToRemovedPeriod = periods.some(
      (period) => isDateInPeriod(occurrence?.scheduledDate, period)
    );
    if (!belongsToRemovedPeriod) return false;

    // Overlapping markers can exist when, for example, a Year was frozen and
    // a Month inside it was frozen separately. Do not clear the snapshot until
    // every marker covering the occurrence has been removed.
    if (findBaselinePeriodContainingDate(scenario, occurrence?.scheduledDate)) {
      return false;
    }
    return true;
  }, timestamp);
}

export async function unfreezePeriodBaseline(scenarioId, rawPeriod) {
  return runCommand(
    scenarioId,
    'Period baseline unfrozen',
    (scenario, timestamp) => {
      const period = normalizePeriod(rawPeriod);
      const identity = periodIdentity(period);
      const markerIndex = scenario.baselinePeriods.findIndex(
        (candidate) => periodIdentity(normalizePeriod(candidate)) === identity
      );
      if (markerIndex < 0) {
        return { baselinePeriod: null, affectedOccurrenceKeys: [] };
      }
      scenario.baselinePeriods.splice(markerIndex, 1);
      const affectedOccurrenceKeys = clearBaselineSnapshotsForPeriods(
        scenario,
        [period],
        timestamp
      );

      return { baselinePeriod: period, affectedOccurrenceKeys };
    }
  );
}

export async function unfreezeAllPeriodBaselines(scenarioId) {
  return runCommand(
    scenarioId,
    'All period baselines unfrozen',
    (scenario, timestamp) => {
      const periods = (scenario.baselinePeriods || []).map(
        (period) => normalizePeriod(period)
      );
      scenario.baselinePeriods = [];
      const affectedOccurrenceKeys = clearBaselineSnapshotsWhere(
        scenario,
        () => true,
        timestamp
      );
      return { baselinePeriods: periods, affectedOccurrenceKeys };
    }
  );
}

export async function clearOrphanedBaselineSnapshots(
  scenarioId,
  occurrenceKeys = null
) {
  const requestedKeys = Array.isArray(occurrenceKeys)
    ? new Set(occurrenceKeys.map((key) => String(key || '')))
    : null;
  return runCommand(
    scenarioId,
    'Unlinked baseline snapshots cleared',
    (scenario, timestamp) => {
      const affectedOccurrenceKeys = clearBaselineSnapshotsWhere(
        scenario,
        (occurrence) => (
          (!requestedKeys || requestedKeys.has(String(occurrence?.occurrenceKey || ''))) &&
          !findBaselinePeriodContainingDate(scenario, occurrence?.scheduledDate)
        ),
        timestamp
      );
      return { affectedOccurrenceKeys };
    }
  );
}
