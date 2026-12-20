// projection-engine.js
// Generates financial projections from accounts and the resolved Plan & Actuals timeline.
// Uses scenario-scoped data and calculation utilities

import { generateRecurrenceDates, calculatePeriodicChange } from './calculation-engine.js';
import { expandPeriodicChangeForCalculation } from './periodic-change-utils.js';
import { getScenario, saveProjectionBundle } from '../../app/services/data-service.js';
import { parseDateOnly, formatDateOnly } from '../../shared/date-utils.js';
import { loadLookup } from '../../app/services/lookup-service.js';
import { resolveScenarioOccurrences } from '../queries/resolve-scenario-occurrences.js';
import { isPartialPayment } from '../../shared/payment-utils.js';
import { accountBehaviorAt } from './virtual-budget.js';

const MS_PER_DAY = 1000 * 60 * 60 * 24;
const DAYS_PER_YEAR = 365.25;

function toDateOnly(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + days);
  return next;
}

function isValidDate(value) {
  return value instanceof Date && !Number.isNaN(value.valueOf());
}

function getInclusiveDayCount(startDate, endDate) {
  const start = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  const end = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
  return Math.floor((end - start) / MS_PER_DAY) + 1;
}

function getId(value) {
  return typeof value === 'object' ? value?.id : value;
}

function getPostingDayOfMonth(periodicChange) {
  if (getId(periodicChange?.changeMode) !== 1) return null;
  const day = Number(periodicChange?.postingDayOfMonth);
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
}

function isMonthlyPostingDate(date, requestedDay) {
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  return date.getDate() === Math.min(requestedDay, lastDay);
}

function normalizePeriodicChangeScheduleEntries(scheduleEntries = []) {
  if (!Array.isArray(scheduleEntries)) return [];

  const normalized = scheduleEntries
    .map((entry) => {
      const startDate = entry?.startDate ? parseDateOnly(entry.startDate) : null;
      const endDate = entry?.endDate ? parseDateOnly(entry.endDate) : null;

      return {
        startDate,
        endDate,
        periodicChange: entry?.periodicChange ?? null,
        _raw: entry
      };
    })
    .filter((entry) => isValidDate(entry.startDate));

  normalized.sort((a, b) => a.startDate - b.startDate);
  return normalized;
}

function getScheduledPeriodicChangeForDate({ account, normalizedScheduleEntries, date }) {
  for (const entry of normalizedScheduleEntries) {
    if (date < entry.startDate) break;
    if (!entry.endDate || date <= entry.endDate) {
      return entry.periodicChange;
    }
  }
  return account.periodicChange ?? null;
}

function toDateKey(date) {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

function roundMoney(value) {
  const rounded = Math.round(Number(value || 0) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function resolveOccurrenceSplit(occurrence, absAmount) {
  const hasCapital = occurrence?.capitalAmount !== undefined && occurrence?.capitalAmount !== null;
  const hasInterest = occurrence?.interestAmount !== undefined && occurrence?.interestAmount !== null;
  const role = String(occurrence?.transactionGroupRole || '').toLowerCase();

  if (hasCapital || hasInterest) {
    const rawCapital = hasCapital ? Math.abs(Number(occurrence.capitalAmount || 0)) : null;
    const rawInterest = hasInterest ? Math.abs(Number(occurrence.interestAmount || 0)) : null;

    if (rawCapital === null && rawInterest === null) {
      return { capital: absAmount, interest: 0 };
    }
    if (rawCapital === null) {
      const interest = Math.min(absAmount, rawInterest);
      return { capital: absAmount - interest, interest };
    }
    if (rawInterest === null) {
      const capital = Math.min(absAmount, rawCapital);
      return { capital, interest: absAmount - capital };
    }

    const total = rawCapital + rawInterest;
    if (!total) {
      return role === 'interest'
        ? { capital: 0, interest: absAmount }
        : { capital: absAmount, interest: 0 };
    }
    if (total < absAmount) {
      const residual = absAmount - total;
      return role === 'interest'
        ? { capital: rawCapital, interest: rawInterest + residual }
        : { capital: rawCapital + residual, interest: rawInterest };
    }
    if (total === absAmount) {
      return { capital: rawCapital, interest: rawInterest };
    }

    const scale = absAmount / total;
    return {
      capital: rawCapital * scale,
      interest: rawInterest * scale
    };
  }

  if (role === 'interest' || occurrence?.source === 'derivedPeriodicChange') {
    return { capital: 0, interest: absAmount };
  }

  return { capital: absAmount, interest: 0 };
}

function applyOccurrenceToStates({
  occurrence,
  accountStateById,
  periodStatsByAccountId
}) {
  if (!occurrence) return;

  const amount = Math.abs(Number(occurrence.amount || 0));
  if (!amount) return;

  const split = resolveOccurrenceSplit(occurrence, amount);
  const transactionTypeId = Number(occurrence.transactionTypeId) === 1 ? 1 : 2;
  const primaryAccountId = Number(occurrence.primaryAccountId || 0);
  const secondaryAccountId = Number(occurrence.secondaryAccountId || 0);

  const applyToAccount = (accountId, isIn) => {
    if (!accountId) return;

    const state = accountStateById.get(accountId);
    const stats = periodStatsByAccountId.get(accountId);
    if (!state || !stats) return;
    if (state.account && accountBehaviorAt(state.account, formatDateOnly(occurrence.date)) === 'virtual') return;

    if (isIn) {
      state.balance += amount;
      stats.income += amount;
      stats.capitalIn += split.capital;
      stats.interestIn += split.interest;
      return;
    }

    state.balance -= amount;
    stats.expenses += amount;
    stats.capitalOut += split.capital;
    stats.interestOut += split.interest;
  };

  // Primary side: Money In => in, Money Out => out.
  applyToAccount(primaryAccountId, transactionTypeId === 1);

  // Secondary side mirrors direction (Money In => out, Money Out => in).
  if (secondaryAccountId && secondaryAccountId !== primaryAccountId) {
    applyToAccount(secondaryAccountId, transactionTypeId === 2);
  }
}

function createDerivedPeriodicChangeOccurrence({
  account,
  delta,
  date,
  accountIdsSet
}) {
  const amount = Math.abs(Number(delta || 0));
  if (!amount) return null;

  const direction = String(account?.interestPostingDirection || '').trim().toLowerCase();
  let transactionTypeId;
  if (direction === 'expense' || direction === 'out' || direction === 'outflow' || direction === 'debit') {
    transactionTypeId = 2;
  } else if (direction === 'income' || direction === 'in' || direction === 'inflow' || direction === 'credit') {
    transactionTypeId = 1;
  } else {
    transactionTypeId = delta >= 0 ? 1 : 2;
  }

  const primaryAccountId = Number(account?.id || 0);
  const candidateSecondaryId = Number(account?.interestAccountId || 0);
  const secondaryAccountId =
    candidateSecondaryId &&
    candidateSecondaryId !== primaryAccountId &&
    accountIdsSet.has(candidateSecondaryId)
      ? candidateSecondaryId
      : null;

  return {
    date,
    dateKey: toDateKey(date),
    primaryAccountId,
    secondaryAccountId,
    transactionTypeId,
    amount,
    description: 'Derived periodic change posting',
    source: 'derivedPeriodicChange',
    sourceTransactionId: null,
    transactionGroupRole: 'interest',
    capitalAmount: 0,
    interestAmount: amount
  };
}

/**
 * Generate projections for a scenario
 * @param {number} scenarioId - The scenario ID to generate projections for
 * @param {Object} options - Generation options
 * @param {string} options.asOfDate - Optional YYYY-MM-DD date for overdue open commitments
 * @param {string} options.openCommitmentStartDate - Optional explicit history boundary for overdue commitments
 * @param {string} options.periodicity - 'daily', 'weekly', 'monthly' (default), 'quarterly', 'yearly'
 * @returns {Promise<Array>} - Array of projection records
 */
export async function generateProjections(scenarioId, options = {}) {
  const lookupData = await loadLookup('lookup-data.json');
  const scenario = await getScenario(scenarioId);
  if (!scenario) {
    throw new Error(`Scenario ${scenarioId} not found`);
  }

  const projectionConfig = getProjectionConfig({ scenario, options });
  const projections = await generateProjectionsForScenario(scenario, options, lookupData);

  const saved = await saveProjectionBundle(scenarioId, {
    config: projectionConfig,
    rows: projections,
    generatedAt: new Date().toISOString(),
    expectedStaleAt: scenario?.projection?.staleAt ?? null
  });
  if (!saved) {
    const error = new Error(
      'Projection inputs changed during refresh. The newer plan will be recalculated next.'
    );
    error.code = 'projection-inputs-changed';
    throw error;
  }

  return projections;
}

function coercePeriodTypeId(value) {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object') {
    const id = Number(value.id);
    return Number.isFinite(id) ? id : null;
  }
  const str = value != null ? String(value).toLowerCase() : '';
  if (str === 'day' || str === 'daily') return 1;
  if (str === 'week' || str === 'weekly') return 2;
  if (str === 'month' || str === 'monthly') return 3;
  if (str === 'quarter' || str === 'quarterly') return 4;
  if (str === 'year' || str === 'yearly') return 5;
  return null;
}

function getProjectionConfig({ scenario, options = {} }) {
  const config = scenario?.projection?.config || {};
  const timeframe = scenario?.timeframe || config;
  const startDate = options.startDate || timeframe.startDate || null;
  const endDate = options.endDate || timeframe.endDate || null;
  const periodTypeIdRaw = options.periodTypeId ?? timeframe.periodTypeId ?? 3;
  const periodTypeId = coercePeriodTypeId(periodTypeIdRaw) || 3;
  const asOfDate = options.asOfDate ?? config.asOfDate ?? null;
  const openCommitmentStartDate =
    options.openCommitmentStartDate ?? config.openCommitmentStartDate ?? null;

  return {
    startDate,
    endDate,
    periodTypeId,
    ...(asOfDate ? { asOfDate } : {}),
    ...(openCommitmentStartDate ? { openCommitmentStartDate } : {})
  };
}

function partialProjectionPart(occurrence, amount, date, suffix) {
  const ratio = occurrence.forecastAmount ? amount / occurrence.forecastAmount : 0;
  return { ...occurrence, occurrenceKey: `${occurrence.occurrenceKey}:${suffix}`, forecastDate: date, forecastAmount: amount,
    capitalAmount: occurrence.capitalAmount == null ? null : occurrence.capitalAmount * ratio,
    interestAmount: occurrence.interestAmount == null ? null : occurrence.interestAmount * ratio };
}

export async function generateProjectionsForScenario(scenario, options = {}, lookupDataOverride = null) {
  const projectionConfig = getProjectionConfig({ scenario, options });
  const lookupData = lookupDataOverride || (await loadLookup('lookup-data.json'));

  const accounts = scenario.accounts || [];
  const startDate = parseDateOnly(projectionConfig.startDate);
  const endDate = parseDateOnly(projectionConfig.endDate);
  if (!startDate || !endDate) {
    throw new Error('Scenario timeframe is missing startDate or endDate');
  }

  const { occurrences: resolvedOccurrences } = resolveScenarioOccurrences({
    scenario,
    startDate: projectionConfig.startDate,
    endDate: projectionConfig.endDate,
    asOfDate: projectionConfig.asOfDate ?? null,
    openCommitmentStartDate: projectionConfig.openCommitmentStartDate ?? null,
    lookupData
  });

  const transactionOccurrences = resolvedOccurrences
    .filter((occurrence) => occurrence.isIncludedInForecast && occurrence.validForProjection)
    .flatMap(occurrence => occurrence.virtualBudget ? [
      ...(occurrence.virtualActualAmount ? [{ ...occurrence, occurrenceKey: `${occurrence.occurrenceKey}:actual`,
        forecastDate: occurrence.virtualBudget.actualDate || occurrence.virtualBudget.endDate,
        forecastAmount: occurrence.virtualActualAmount }] : []),
      ...(occurrence.remainingCommitmentAmount ? [{ ...occurrence, occurrenceKey: `${occurrence.occurrenceKey}:remaining`,
        forecastAmount: occurrence.remainingCommitmentAmount }] : [])
    ] : isPartialPayment(occurrence) ? [
      partialProjectionPart(occurrence, occurrence.actualAmount, occurrence.actualDate, 'actual'),
      ...(occurrence.remainingCommitmentAmount ? [partialProjectionPart(occurrence, occurrence.remainingCommitmentAmount,
        occurrence.remainingForecastDate, 'remaining')] : [])
    ] : [occurrence])
    .map((occurrence) => {
      const occurrenceDate = parseDateOnly(occurrence.forecastDate);
      return {
        date: occurrenceDate,
        dateKey: toDateKey(occurrenceDate),
        primaryAccountId: occurrence.primaryAccountId,
        secondaryAccountId: occurrence.secondaryAccountId,
        transactionTypeId: occurrence.forecastAmount < 0 ? (occurrence.transactionTypeId === 1 ? 2 : 1) : occurrence.transactionTypeId,
        amount: Math.abs(occurrence.forecastAmount),
        description: occurrence.description || '',
        sourceTransactionId: occurrence.sourceTransactionId,
        sourceOccurrenceId: occurrence.sourceOccurrenceId ?? null,
        occurrenceKey: occurrence.occurrenceKey,
        source: 'resolved-plan',
        transactionGroupId: occurrence.transactionGroupId ?? null,
        transactionGroupRole: occurrence.transactionGroupRole ?? null,
        capitalAmount: occurrence.capitalAmount ?? null,
        interestAmount: occurrence.interestAmount ?? null
      };
    });

  transactionOccurrences.sort((a, b) => a.dateKey - b.dateKey);

  // Projection period type is an engine-only concept (not tied to UI view period controls).
  const periodTypeId = Number(projectionConfig.periodTypeId) || 3;
  const periodIdToString = {
    1: 'daily',
    2: 'weekly',
    3: 'monthly',
    4: 'quarterly',
    5: 'yearly'
  };
  const periodicity = options.periodicity || periodIdToString[periodTypeId] || 'monthly';
  const periods = generatePeriods(startDate, endDate, periodicity);

  const accountIdsSet = new Set(
    (accounts || []).map((a) => Number(a?.id || 0)).filter(Boolean)
  );
  const accountStateById = new Map();
  (accounts || []).forEach((account) => {
    const accountId = Number(account?.id || 0);
    if (!accountId) return;
    accountStateById.set(accountId, {
      account,
      balance: Number(account?.startingBalance || 0),
      simpleInterestState: {
        principalBase: Number(account?.startingBalance || 0),
        elapsedYears: 0
      },
      normalizedScheduleEntries: normalizePeriodicChangeScheduleEntries(account?.periodicChangeSchedule)
    });
  });

  const projections = [];
  let nextProjectionId = 1;
  let occurrenceCursor = 0;

  periods.forEach((period, periodIndex) => {
    const periodStart = period.start;
    const periodEnd = period.end;
    const periodStartKey = toDateKey(periodStart);
    const periodEndKey = toDateKey(periodEnd);

    const periodStatsByAccountId = new Map();
    (accounts || []).forEach((account) => {
      const accountId = Number(account?.id || 0);
      if (!accountId) return;
      periodStatsByAccountId.set(accountId, {
        income: 0,
        expenses: 0,
        capitalIn: 0,
        capitalOut: 0,
        interestIn: 0,
        interestOut: 0
      });
    });

    while (
      occurrenceCursor < transactionOccurrences.length &&
      transactionOccurrences[occurrenceCursor].dateKey < periodStartKey
    ) {
      occurrenceCursor += 1;
    }

    const periodTransactionOccurrences = [];
    let periodOccurrenceIndex = occurrenceCursor;
    while (
      periodOccurrenceIndex < transactionOccurrences.length &&
      transactionOccurrences[periodOccurrenceIndex].dateKey <= periodEndKey
    ) {
      periodTransactionOccurrences.push(transactionOccurrences[periodOccurrenceIndex]);
      periodOccurrenceIndex += 1;
    }
    occurrenceCursor = periodOccurrenceIndex;

    // Percentage changes with an explicit posting day are applied as dated
    // events. This keeps interest in chronological order with cash movements
    // and clamps day 29-31 to the end of shorter months.
    const exactPostingEvents = [];
    (accounts || []).forEach((account) => {
      const accountId = Number(account?.id || 0);
      const accountState = accountStateById.get(accountId);
      if (!accountId || !accountState) return;

      for (let date = toDateOnly(periodStart); date <= periodEnd; date = addDays(date, 1)) {
        if (accountBehaviorAt(account, formatDateOnly(date)) === 'virtual') continue;
        const periodicChange = getScheduledPeriodicChangeForDate({
          account,
          normalizedScheduleEntries: accountState.normalizedScheduleEntries || [],
          date
        });
        const postingDay = getPostingDayOfMonth(periodicChange);
        if (!postingDay || !isMonthlyPostingDate(date, postingDay)) continue;
        const expandedPeriodicChange = expandPeriodicChangeForCalculation(periodicChange, lookupData);
        if (!expandedPeriodicChange) continue;
        exactPostingEvents.push({
          kind: 'periodic-posting',
          date: toDateOnly(date),
          dateKey: toDateKey(date),
          account,
          expandedPeriodicChange
        });
      }
    });

    const datedEvents = [
      ...periodTransactionOccurrences.map((occurrence) => ({
        kind: 'transaction',
        dateKey: occurrence.dateKey,
        occurrence
      })),
      ...exactPostingEvents
    ].sort((a, b) => {
      const dateDifference = a.dateKey - b.dateKey;
      if (dateDifference) return dateDifference;
      // Cash movements on the posting date affect that day's closing balance,
      // so interest posts after the dated transactions.
      return a.kind === b.kind ? 0 : (a.kind === 'transaction' ? -1 : 1);
    });

    datedEvents.forEach((event) => {
      if (event.kind === 'transaction') {
        applyOccurrenceToStates({
          occurrence: event.occurrence,
          accountStateById,
          periodStatsByAccountId
        });
        return;
      }

      const accountId = Number(event.account?.id || 0);
      const accountState = accountStateById.get(accountId);
      if (!accountState) return;
      const beforeBalance = Number(accountState.balance || 0);
      const changeTypeId = getId(event.expandedPeriodicChange.changeType);
      let delta = 0;
      if (changeTypeId === 1) {
        const rate = Number(event.expandedPeriodicChange.value || 0) / 100;
        delta = accountState.simpleInterestState.principalBase * rate / 12;
        accountState.simpleInterestState.elapsedYears += 1 / 12;
      } else {
        const afterBalance = calculatePeriodicChange(beforeBalance, event.expandedPeriodicChange, 1 / 12);
        delta = afterBalance - beforeBalance;
      }
      if (!delta) return;

      applyOccurrenceToStates({
        occurrence: createDerivedPeriodicChangeOccurrence({
          account: event.account,
          delta,
          date: event.date,
          accountIdsSet
        }),
        accountStateById,
        periodStatsByAccountId
      });
    });

    // Convert account periodic change deltas into derived posting occurrences.
    (accounts || []).forEach((account) => {
      const accountId = Number(account?.id || 0);
      if (!accountId) return;

      const accountState = accountStateById.get(accountId);
      if (!accountState) return;

      const normalizedScheduleEntries = accountState.normalizedScheduleEntries || [];

      if (normalizedScheduleEntries.length > 0) {
        const changePoints = [toDateOnly(periodStart)];
        if (account.behavior === 'virtual' && account.behaviorEffectiveDate) {
          const cutover = parseDateOnly(account.behaviorEffectiveDate);
          if (cutover > periodStart && cutover <= periodEnd) changePoints.push(cutover);
        }

        normalizedScheduleEntries.forEach((entry) => {
          if (entry.startDate > periodStart && entry.startDate <= periodEnd) {
            changePoints.push(toDateOnly(entry.startDate));
          }
          if (entry.endDate) {
            const nextDay = addDays(entry.endDate, 1);
            if (nextDay > periodStart && nextDay <= periodEnd) {
              changePoints.push(toDateOnly(nextDay));
            }
          }
        });

        const uniquePoints = Array.from(
          new Map(changePoints.map((d) => [d.valueOf(), d])).values()
        ).sort((a, b) => a - b);

        uniquePoints.forEach((segmentStart, idx) => {
          const segmentEnd =
            idx + 1 < uniquePoints.length ? addDays(uniquePoints[idx + 1], -1) : toDateOnly(periodEnd);
          if (segmentStart > segmentEnd || accountBehaviorAt(account, formatDateOnly(segmentStart)) === 'virtual') return;

          const pcForSegment = getScheduledPeriodicChangeForDate({
            account,
            normalizedScheduleEntries,
            date: segmentStart
          });
          if (!pcForSegment) return;
          if (getPostingDayOfMonth(pcForSegment)) return;

          const expandedPC = expandPeriodicChangeForCalculation(pcForSegment, lookupData);
          if (!expandedPC) return;

          const yearsDiff = getInclusiveDayCount(segmentStart, segmentEnd) / DAYS_PER_YEAR;
          if (!yearsDiff) return;

          const beforeBalance = Number(accountState.balance || 0);
          const changeModeId = getId(expandedPC.changeMode);
          const changeTypeId = getId(expandedPC.changeType);

          let afterBalance;
          if (changeModeId === 1 && changeTypeId === 1) {
            const rate = (expandedPC.value || 0) / 100;
            const simpleInterestDelta = accountState.simpleInterestState.principalBase * rate * yearsDiff;
            afterBalance = beforeBalance + simpleInterestDelta;
          } else {
            afterBalance = calculatePeriodicChange(beforeBalance, expandedPC, yearsDiff);
          }

          const delta = afterBalance - beforeBalance;
          if (!delta) return;

          const derivedOccurrence = createDerivedPeriodicChangeOccurrence({
            account,
            delta,
            date: segmentEnd,
            accountIdsSet
          });

          applyOccurrenceToStates({
            occurrence: derivedOccurrence,
            accountStateById,
            periodStatsByAccountId
          });
        });
      } else if (account.periodicChange) {
        if (accountBehaviorAt(account, formatDateOnly(periodStart)) === 'virtual') return;
        if (getPostingDayOfMonth(account.periodicChange)) return;
        const expandedPC = expandPeriodicChangeForCalculation(account.periodicChange, lookupData);
        if (!expandedPC) return;

        const cutover = account.behavior === 'virtual' && account.behaviorEffectiveDate ? parseDateOnly(account.behaviorEffectiveDate) : null;
        const interestEnd = cutover && cutover > periodStart && cutover <= periodEnd ? addDays(cutover, -1) : periodEnd;
        const yearsDiffPeriod = getInclusiveDayCount(periodStart, interestEnd) / DAYS_PER_YEAR;
        if (!yearsDiffPeriod) return;

        const beforeBalance = Number(accountState.balance || 0);
        const changeModeId = getId(expandedPC.changeMode);
        const changeTypeId = getId(expandedPC.changeType);

        let delta = 0;
        if (changeModeId === 1 && changeTypeId === 1) {
          const rate = (expandedPC.value || 0) / 100;
          const previousInterest = accountState.simpleInterestState.principalBase * rate * accountState.simpleInterestState.elapsedYears;
          const nextElapsedYears = accountState.simpleInterestState.elapsedYears + yearsDiffPeriod;
          const nextInterest = accountState.simpleInterestState.principalBase * rate * nextElapsedYears;
          delta = nextInterest - previousInterest;
          accountState.simpleInterestState.elapsedYears = nextElapsedYears;
        } else {
          const afterBalance = calculatePeriodicChange(beforeBalance, expandedPC, yearsDiffPeriod);
          delta = afterBalance - beforeBalance;
        }

        if (!delta) return;

        const derivedOccurrence = createDerivedPeriodicChangeOccurrence({
          account,
          delta,
          date: interestEnd,
          accountIdsSet
        });

        applyOccurrenceToStates({
          occurrence: derivedOccurrence,
          accountStateById,
          periodStatsByAccountId
        });
      }
    });

    (accounts || []).forEach((account) => {
      const accountId = Number(account?.id || 0);
      if (!accountId) return;

      const state = accountStateById.get(accountId);
      const stats = periodStatsByAccountId.get(accountId);
      if (!state || !stats) return;
      const isVirtual = accountBehaviorAt(account, formatDateOnly(periodEnd)) === 'virtual';
      if (isVirtual) state.balance = 0;

      const income = roundMoney(stats.income);
      const expenses = roundMoney(stats.expenses);
      const capitalIn = roundMoney(stats.capitalIn);
      const capitalOut = roundMoney(stats.capitalOut);
      const interestIn = roundMoney(stats.interestIn);
      const interestOut = roundMoney(stats.interestOut);
      const interest = roundMoney(interestIn - interestOut);
      const netChange = roundMoney(income - expenses);

      projections.push({
        id: nextProjectionId++,
        scenarioId: scenario.id,
        accountId: account.id,
        account: account.name,
        date: formatDateOnly(periodStart),
        balance: roundMoney(state.balance),
        ...(isVirtual ? { accountBehavior: 'virtual', isCashBalance: false } : {}),
        income,
        expenses,
        netChange,
        interest,
        capitalIn,
        capitalOut,
        interestIn,
        interestOut,
        period: periodIndex + 1
      });
    });
  });

  return projections;
}

/**
 * Generate period boundaries based on periodicity
 * @param {Date} start - Start date
 * @param {Date} end - End date
 * @param {string} periodicity - Periodicity type
 * @returns {Array} - Array of {start, end} objects
 */
function generatePeriods(start, end, periodicity) {
  const periods = [];
  // Start from the scenario start date (do NOT align to period boundary for first period)
  // This ensures we only calculate projections for dates where transactions can actually occur
  let currentStart = new Date(start);
  currentStart.setHours(0, 0, 0, 0);
  
  let isFirstPeriod = true;

  // Iterate by stepping to next period start; include periods where the start is <= end
  while (currentStart <= end) {
    let periodStart = new Date(currentStart);
    let periodEnd;

    // Calculate period end based on periodicity
    if (isFirstPeriod) {
      // For the first period, extend to the end of the current period boundary
      switch (periodicity) {
        case 'daily':
          periodEnd = new Date(periodStart);
          break;
        case 'weekly':
          // Find the end of the week (Sunday) from the start date
          const daysToWeekEnd = 6 - periodStart.getDay();
          periodEnd = new Date(periodStart);
          periodEnd.setDate(periodEnd.getDate() + daysToWeekEnd);
          break;
        case 'monthly':
          periodEnd = new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, 0); // last day of month
          break;
        case 'quarterly':
          const startQuarter = Math.floor(periodStart.getMonth() / 3);
          periodEnd = new Date(periodStart.getFullYear(), (startQuarter + 1) * 3, 0);
          break;
        case 'yearly':
          periodEnd = new Date(periodStart.getFullYear(), 11, 31);
          break;
        default:
          periodEnd = new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, 0);
      }
    } else {
      // For subsequent periods, use standard period lengths
      switch (periodicity) {
        case 'daily':
          periodEnd = new Date(periodStart);
          break;
        case 'weekly':
          periodEnd = new Date(periodStart);
          periodEnd.setDate(periodEnd.getDate() + 6); // week = 7 days starting at periodStart
          break;
        case 'monthly':
          periodEnd = new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, 0); // last day of month
          break;
        case 'quarterly':
          periodEnd = new Date(periodStart.getFullYear(), periodStart.getMonth() + 3, 0);
          break;
        case 'yearly':
          periodEnd = new Date(periodStart.getFullYear(), 11, 31);
          break;
        default:
          periodEnd = new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, 0);
      }
    }

    // Clip to scenario end
    if (periodEnd > end) periodEnd = new Date(end);

    // Normalize times to local boundaries to avoid UTC formatting shifts
    const ps = new Date(periodStart);
    ps.setHours(0, 0, 0, 0);
    const pe = new Date(periodEnd);
    pe.setHours(0, 0, 0, 0);

    // Only include if periodStart is within the scenario window
    if (ps <= end) {
      periods.push({ start: ps, end: pe });
    }

    // Advance currentStart to the next period's start
    // After the first period, align to period boundaries
    if (isFirstPeriod) {
      isFirstPeriod = false;
      // Move to the start of the next period boundary
      switch (periodicity) {
        case 'daily':
          currentStart = new Date(periodEnd);
          currentStart.setDate(currentStart.getDate() + 1);
          break;
        case 'weekly':
          currentStart = new Date(periodEnd);
          currentStart.setDate(currentStart.getDate() + 1);
          // Align to Monday (start of week)
          const day = currentStart.getDay();
          const daysToMonday = (1 - day + 7) % 7; // days forward to reach Monday
          currentStart.setDate(currentStart.getDate() + daysToMonday);
          break;
        case 'monthly':
          currentStart = new Date(periodEnd.getFullYear(), periodEnd.getMonth() + 1, 1);
          break;
        case 'quarterly':
          currentStart = new Date(periodEnd.getFullYear(), periodEnd.getMonth() + 1, 1);
          // Align to quarter boundary
          currentStart = new Date(currentStart.getFullYear(), Math.floor(currentStart.getMonth() / 3) * 3, 1);
          break;
        case 'yearly':
          currentStart = new Date(periodEnd.getFullYear() + 1, 0, 1);
          break;
        default:
          currentStart = new Date(periodEnd.getFullYear(), periodEnd.getMonth() + 1, 1);
      }
    } else {
      // Standard period advancement for aligned periods
      switch (periodicity) {
        case 'daily':
          currentStart.setDate(currentStart.getDate() + 1);
          break;
        case 'weekly':
          currentStart.setDate(currentStart.getDate() + 7);
          break;
        case 'monthly':
          currentStart = new Date(currentStart.getFullYear(), currentStart.getMonth() + 1, 1);
          break;
        case 'quarterly':
          currentStart = new Date(currentStart.getFullYear(), currentStart.getMonth() + 3, 1);
          break;
        case 'yearly':
          currentStart = new Date(currentStart.getFullYear() + 1, 0, 1);
          break;
        default:
          currentStart = new Date(currentStart.getFullYear(), currentStart.getMonth() + 1, 1);
      }
    }
  }

  return periods;
}
