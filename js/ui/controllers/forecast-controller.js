// forecast-controller.js
// Manages the Forecast page with scenario-centric model
// Displays accounts, transactions, budgets, and projections based on the selected workflow


import { createGrid, refreshGridData, formatMoneyDisplay, formatNumberDisplay } from '../components/grids/grid-factory.js';
import * as ScenarioManager from '../../app/managers/scenario-manager.js';
import * as AccountManager from '../../app/managers/account-manager.js';
import * as TransactionManager from '../../app/managers/transaction-manager.js';
import { accountBehaviorAt } from '../../domain/calculations/virtual-budget.js';
import { openRecurrenceModal } from '../components/modals/recurrence-modal.js';
import { openPeriodicChangeModal } from '../components/modals/periodic-change-modal.js?v=20260901-strategy-matrix-35';
import { getPeriodicChangeDescription } from '../../domain/calculations/periodic-change-utils.js';
import { openTextInputModal } from '../components/modals/text-input-modal.js';
import { openTimeframeModal } from '../components/modals/timeframe-modal.js';
import { openBudgetReviewReminderModal } from '../components/modals/budget-review-reminder-modal.js';
import { openStatementReconciliationModal } from '../components/modals/statement-reconciliation-modal.js';
import { createFilterModal } from '../components/modals/filter-modal.js';
import { ensureLegacyBrowserDataReviewed } from '../components/modals/data-upgrade-modal.js?v=20260829-general-workflow-8';
import '../../shared/keyboard-shortcuts.js';
import { loadGlobals } from '../../global-app.js';
import { createLogger } from '../../shared/logger.js';
import { notifyError, notifySuccess, confirmDialog } from '../../shared/notifications.js';
import { initTooltips } from '../../shared/tooltips.js';
import {
  getScenarioProjectionRows,
  getScenarioTimeframe,
  mapPeriodTypeNameToId,
  normalizeUiState
} from '../../shared/app-data-utils.js?v=20260928-scenario-timeframe-charts-55';
import {
  DEFAULT_WORKFLOW_ID,
  WORKFLOWS,
  getWorkflowActivity,
  getWorkflowById
} from '../../shared/workflow-registry.js?v=workshop-business-model-1';
import * as UiStateManager from '../../app/managers/ui-state-manager.js';
import { normalizeCanonicalTransaction, transformTransactionToRows, mapEditToCanonical } from '../transforms/transaction-row-transformer.js';
import { loadLookup } from '../../app/services/lookup-service.js';
import { buildGridContainer } from '../components/forecast/forecast-layout.js?v=persistent-agent-2';
import {
  updateTransactionTotals as updateTransactionTotalsCore,
  updateBudgetTotals as updateBudgetTotalsCore
} from '../components/forecast/forecast-totals.js';
import {
  getFilteredProjections as getFilteredProjectionsCore,
  updateProjectionTotals as updateProjectionTotalsCore
} from '../components/forecast/forecast-projections.js';
import {
  filterAccountsByScope,
  populateAccountSelect
} from '../components/widgets/account-selector-filter.js?v=20260901-account-group-filter-42';

import { loadGeneratePlanSection as loadGeneratePlanSectionCore } from '../components/forecast/forecast-generate-plan.js?v=workshop-pause-range-1';
import {
  buildAccountsGridColumns as buildAccountsGridColumnsCore,
  openAccountEditor,
  disposeVirtualEditors,
  loadAccountsGrid as loadAccountsGridCore
} from '../components/grids/accounts-grid.js';
import {
  loadMasterTransactionsGrid as loadMasterTransactionsGridCore,
  teardownRecurringRulesDetailGrid
} from '../components/grids/transactions-grid.js?v=recurring-layout-fdb5596';
import {
  loadPlanActualsGrid as loadPlanActualsGridCore,
  teardownPlanActualsGrid as teardownPlanActualsGridCore
} from '../components/grids/plan-actuals-grid.js?v=recurring-layout-fdb5596';
import {
  loadProjectionsSection as loadProjectionsSectionCore
} from '../components/forecast/forecast-projections-section.js?v=20260928-scenario-timeframe-charts-55';
import { renderBudgetReviewReminders } from '../components/forecast/budget-review-reminders.js';
import { openScenarioNotes } from '../components/modals/scenario-notes-modal.js';

const logger = createLogger('ForecastController');

import { formatDateOnly, parseDateOnly } from '../../shared/date-utils.js';

import {
  getDefaultFundSettings,
  buildProjectionsIndex,
  getBalanceAsOf,
  computeNav,
  computeContributionRedemptionTotals,
  computeFixedSharesReport,
  computeInvestorFlows
} from '../../domain/utils/fund-utils.js';

import {
  getScenarios,
  getScenario,
  getTransactions,
  createTransaction,
  createAccount,
  getScenarioPeriods
} from '../../app/services/data-service.js';
import { generateProjections } from '../../domain/calculations/projection-engine.js?v=20260928-scenario-timeframe-charts-55';
import { initializeCloudSync } from '../../app/services/cloud-sync-coordinator.js?v=workshop-recovery-1';

let currentScenario = null;
let uiState = null;
const PLAN_ACTUALS_WORKSPACE_STORAGE_KEY = 'ftrack:plan-actuals-workspaces:v1';
let currentWorkflowId = DEFAULT_WORKFLOW_ID;
let transactionsAccountFilterId = null; // Track account filter for transactions view (independent of budget/projections)
let transactionsAccountScope = ''; // Optional account type/group used to shorten recurring account lists
let budgetAccountFilterId = null; // Track account filter for budget view (independent of transactions/projections)
let budgetAccountScope = ''; // Optional account type/group used to shorten Period account lists
let projectionsAccountFilterId = null; // Track account filter for projections view (independent of transactions/budget)
let actualPeriod = null; // Selected period for actual transactions
let actualPeriodType = 'Month'; // Selected period type for transactions view
let projectionPeriod = null; // Selected period for projections view
let projectionPeriodType = 'Month'; // Selected period type for projections view
let budgetPeriod = null; // Selected period for budget view
let budgetPeriodType = 'Month'; // Selected period type for budget view
let transactionsPeriods = []; // Calculated periods for transactions view
let budgetPeriods = []; // Calculated periods for budget view
let projectionPeriods = []; // Calculated periods for projections view

// Transactions context - additional filter state
let transactionsStatusFilter = ''; // '' = All, 'planned', 'actual'
let transactionsGroupBy = ''; // '' = None, 'transactionTypeName', 'statusName', 'secondaryAccountName', 'recurrenceDescription'
let transactionsAllPeriodsExpanded = false; // When period is All, show expanded transactions vs collapsed

// Budget context - additional filter state
let budgetStatusFilter = ''; // '' = All, 'planned', 'actual'
let budgetHistoryFilter = ''; // '' = All, 'closed', 'captured', 'live'
let budgetExceptionFilter = '';
let budgetGroupBy = ''; // '' = None, 'transactionTypeName', 'statusName', 'secondaryAccountName'

// Projections context - additional filter state
let projectionsGroupBy = ''; // '' = None, 'accountType', 'secondaryAccountName'

let planningRefreshGeneration = 0;
let pendingPlanningRefresh = null;
let activePlanningRefresh = null;
let planningRefreshDrainPromise = null;
const planningNavigationGenerations = {
  scenario: 0,
  workflow: 0,
  refresh: 0,
  projection: 0
};
let planningNavigationTail = Promise.resolve();
let planningNavigationPendingCount = 0;
let resolvePlanningNavigationIdle = null;
let planningNavigationIdlePromise = Promise.resolve();
let scenariosTable = null; // Store scenarios table instance to preserve selection/scroll
let masterTransactionsTable = null; // Store transactions table instance for filtering
let masterBudgetTable = null; // Store budget table instance for filtering
let fundSummaryTable = null; // Store fund summary table instance to reduce jumping
let generalSummaryTable = null; // Store general summary table instance to reduce jumping
let summaryCardsAccountTypeFilter = 'All';
let generalSummaryScope = '';
let generalSummaryAccountId = 0;

const PERIOD_TYPE_ID_TO_NAME = {
  1: 'Day',
  2: 'Week',
  3: 'Month',
  4: 'Quarter',
  5: 'Year'
};

// ===== STATE INTERFACE FUNCTIONS =====
// These provide getter/setter pairs for each filter context (Transactions, Budget, Projections)

function createTransactionsStateInterface() {
  return {
    getAccountFilterId: () => transactionsAccountFilterId,
    setAccountFilterId: (id) => { transactionsAccountFilterId = id; },
    getAccountScope: () => transactionsAccountScope,
    setAccountScope: (scope) => { transactionsAccountScope = scope || ''; },
    getStatusFilter: () => transactionsStatusFilter,
    setStatusFilter: (status) => { transactionsStatusFilter = status; },
    getPeriodType: () => actualPeriodType,
    setPeriodType: (type) => { actualPeriodType = type; },
    getPeriod: () => actualPeriod,
    setPeriod: (periodId) => { actualPeriod = periodId; },
    getPeriods: () => transactionsPeriods,
    setPeriods: (periods) => { transactionsPeriods = periods; },
    getGroupBy: () => transactionsGroupBy,
    setGroupBy: (field) => { transactionsGroupBy = field; },
    getAllPeriodsExpanded: () => transactionsAllPeriodsExpanded,
    setAllPeriodsExpanded: (flag) => { transactionsAllPeriodsExpanded = flag; }
  };
}

function createBudgetStateInterface() {
  return {
    getAccountFilterId: () => budgetAccountFilterId,
    setAccountFilterId: (id) => { budgetAccountFilterId = id; },
    getAccountScope: () => budgetAccountScope,
    setAccountScope: (scope) => { budgetAccountScope = scope || ''; },
    getStatusFilter: () => budgetStatusFilter,
    setStatusFilter: (status) => { budgetStatusFilter = status; },
    getHistoryFilter: () => budgetHistoryFilter,
    setHistoryFilter: (history) => { budgetHistoryFilter = history; },
    getPeriodType: () => budgetPeriodType,
    setPeriodType: (type) => { budgetPeriodType = type; },
    getPeriod: () => budgetPeriod,
    setPeriod: (periodId) => { budgetPeriod = periodId; },
    getPeriods: () => budgetPeriods,
    setPeriods: (periods) => { budgetPeriods = periods; },
    getGroupBy: () => budgetGroupBy,
    setGroupBy: (field) => { budgetGroupBy = field; }
  };
}

function createProjectionsStateInterface() {
  return {
    getAccountFilterId: () => projectionsAccountFilterId,
    setAccountFilterId: (id) => { projectionsAccountFilterId = id; },
    getPeriodType: () => projectionPeriodType,
    setPeriodType: (type) => { projectionPeriodType = type; },
    getPeriod: () => projectionPeriod,
    setPeriod: (periodId) => { projectionPeriod = periodId; },
    getPeriods: () => projectionPeriods,
    setPeriods: (periods) => { projectionPeriods = periods; },
    getGroupBy: () => projectionsGroupBy,
    setGroupBy: (field) => { projectionsGroupBy = field; }
  };
}

function getPageScrollSnapshot() {
  try {
    return {
      x: window.scrollX || 0,
      y: window.scrollY || 0
    };
  } catch (_) {
    return { x: 0, y: 0 };
  }

}

function restorePageScroll(snapshot) {
  if (!snapshot) return;
  try {
    requestAnimationFrame(() => {
      try {
        window.scrollTo(snapshot.x || 0, snapshot.y || 0);
      } catch (_) {
        // ignore
      }
    });
  } catch (_) {
    // ignore
  }
}

function renderSummaryExplainBlock({ calc = '', use = '', shows = '' } = {}) {
  // Explanations are shown as hover tooltips to reduce visual clutter.
  // Kept as a helper for compatibility with older call sites.
  return '';
}

function renderSummaryMetric({
  label,
  valueHtml,
  valueClass = '',
  calc = '',
  use = '',
  shows = ''
}) {
  const cls = valueClass ? ` ${valueClass}` : '';
  const lines = [];
  if (calc) lines.push(`Calc: ${calc}`);
  if (use) lines.push(`Uses: ${use}`);
  if (shows) lines.push(`Shows: ${shows}`);
  const tooltip = lines.join('\n');
  const tooltipAttr = tooltip
    ? ` data-tooltip="${tooltip.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;').replaceAll('\n', '&#10;')}"`
    : '';
  const tooltipCls = tooltip ? ' has-tooltip' : '';

  return `<div class="summary-card-row"><span class="label${tooltipCls}"${tooltipAttr}>${label}</span><span class="value${cls}${tooltipCls}"${tooltipAttr}>${valueHtml}</span></div>`;
}

function getProjectionInterestBuckets(projectionRow) {
  const legacyInterest = Number(projectionRow?.interest || 0);
  const earned = Number(
    projectionRow?.interestIn ??
    (legacyInterest > 0 ? legacyInterest : 0)
  );
  const paidAbs = Number(
    projectionRow?.interestOut ??
    (legacyInterest < 0 ? Math.abs(legacyInterest) : 0)
  );

  return {
    earned,
    paidNegative: -Math.abs(paidAbs)
  };
}

function getWorkflowConfig() {
  return getWorkflowById(currentWorkflowId);
}

function getActivityConfig(workflowConfig = getWorkflowConfig()) {
  return getWorkflowActivity(workflowConfig);
}

function setCurrentScenarioIfActive(nextScenario) {
  const activeScenarioId = Number(currentScenario?.id || 0);
  const nextScenarioId = Number(nextScenario?.id || 0);
  if (
    !activeScenarioId ||
    !nextScenarioId ||
    nextScenarioId !== activeScenarioId
  ) {
    logger.warn(
      '[Forecast] Ignored a stale component scenario update.',
      { activeScenarioId, nextScenarioId }
    );
    return false;
  }
  currentScenario = nextScenario;
  return true;
}

function workflowShowsPlanActuals(workflowConfig = getWorkflowConfig()) {
  return getActivityConfig(workflowConfig)?.surface === 'planActuals';
}

function isDebtWorkflow(workflowConfig) {
  return workflowConfig?.summaryMode === 'debt';
}

function isGeneralWorkflow(workflowConfig) {
  return workflowConfig?.summaryMode === 'general';
}

function isFundsWorkflow(workflowConfig) {
  return workflowConfig?.summaryMode === 'funds';
}

async function patchUiState(nextPartial) {
  const planActualsWorkspaceByScenario =
    uiState?.planActualsWorkspaceByScenario || {};
  try {
    const persisted = await UiStateManager.patch(nextPartial);
    uiState = {
      ...persisted,
      planActualsWorkspaceByScenario
    };
  } catch (err) {
    logger.error('[UiState] Failed to persist uiState:', err);
  }
  return uiState;
}

function getPlanActualsWorkspace(scenarioId = currentScenario?.id) {
  const key = String(Number(scenarioId || 0));
  return uiState?.planActualsWorkspaceByScenario?.[key] || {};
}

function normalizePlanActualsWorkspaces(workspaces) {
  return normalizeUiState({
    planActualsWorkspaceByScenario:
      workspaces && typeof workspaces === 'object' ? workspaces : {}
  }).planActualsWorkspaceByScenario;
}

function readPlanActualsWorkspaces() {
  try {
    const raw = localStorage.getItem(PLAN_ACTUALS_WORKSPACE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return normalizePlanActualsWorkspaces(parsed?.workspaces || parsed);
  } catch (err) {
    console.error('[UiState] Failed to read Plan & Actuals workspace:', err);
    return {};
  }
}

function writePlanActualsWorkspaces(workspaces) {
  const normalized = normalizePlanActualsWorkspaces(workspaces);
  localStorage.setItem(PLAN_ACTUALS_WORKSPACE_STORAGE_KEY, JSON.stringify({
    version: 1,
    workspaces: normalized
  }));
  return normalized;
}

function patchPlanActualsWorkspace(partial = {}, scenarioId = currentScenario?.id) {
  const id = Number(scenarioId || 0);
  if (!id) return Promise.resolve(uiState);
  const key = String(id);
  const nextWorkspaces = {
    ...(uiState?.planActualsWorkspaceByScenario || {}),
    [key]: {
      ...getPlanActualsWorkspace(id),
      ...(partial && typeof partial === 'object' ? partial : {})
    }
  };
  uiState = {
    ...(uiState || {}),
    planActualsWorkspaceByScenario: nextWorkspaces
  };
  try {
    const normalized = writePlanActualsWorkspaces(nextWorkspaces);
    uiState.planActualsWorkspaceByScenario = normalized;
  } catch (err) {
    console.error('[UiState] Failed to persist Plan & Actuals workspace:', err);
    logger.error('[UiState] Failed to persist Plan & Actuals workspace:', err);
    notifyError('FTrack could not save the current Plan & Actuals filters.');
  }
  return Promise.resolve(uiState);
}

function restorePlanActualsWorkspace(scenario) {
  const workspace = getPlanActualsWorkspace(scenario?.id);
  const accountIds = new Set((scenario?.accounts || []).map((account) => Number(account.id)));
  const validAccount = (value) => {
    const id = Number(value || 0);
    return id && accountIds.has(id) ? id : null;
  };
  budgetPeriodType = PERIOD_TYPE_ID_TO_NAME[Number(workspace.periodTypeId) || 3] || 'Month';
  budgetPeriod = workspace.periodId || null;
  budgetAccountFilterId = validAccount(workspace.accountId);
  budgetAccountScope = workspace.accountScope || '';
  budgetStatusFilter = workspace.statusFilter || '';
  budgetHistoryFilter = workspace.historyFilter || '';
  budgetExceptionFilter = workspace.exceptionFilter || '';
  budgetGroupBy = workspace.groupBy || '';
  transactionsAccountFilterId = validAccount(workspace.recurringAccountId);
  transactionsAccountScope = workspace.recurringAccountScope || '';
  transactionsGroupBy = workspace.recurringGroupBy || '';
}

async function loadUiState() {
  uiState = await UiStateManager.get();

  const appDataWorkspaces = normalizePlanActualsWorkspaces(
    uiState?.planActualsWorkspaceByScenario || {}
  );
  const preferenceWorkspaces = readPlanActualsWorkspaces();
  const mergedWorkspaces = {
    ...appDataWorkspaces,
    ...preferenceWorkspaces
  };
  uiState = {
    ...(uiState || {}),
    planActualsWorkspaceByScenario: mergedWorkspaces
  };
  if (
    !Object.keys(preferenceWorkspaces).length &&
    Object.keys(appDataWorkspaces).length
  ) {
    try {
      writePlanActualsWorkspaces(appDataWorkspaces);
    } catch (err) {
      console.error('[UiState] Failed to migrate Plan & Actuals workspace:', err);
    }
  }

  currentWorkflowId = getWorkflowById(uiState?.lastWorkflowId || DEFAULT_WORKFLOW_ID)?.id ||
    DEFAULT_WORKFLOW_ID;

  const view = uiState?.viewPeriodTypeIds || {};
  actualPeriodType = PERIOD_TYPE_ID_TO_NAME[Number(view.transactions) || 3] || 'Month';
  budgetPeriodType = PERIOD_TYPE_ID_TO_NAME[Number(view.planActuals) || 3] || 'Month';
  projectionPeriodType = PERIOD_TYPE_ID_TO_NAME[Number(view.projections) || 3] || 'Month';
}

let fundSummaryScope = 'All';

// Update transaction totals in toolbar based on current filtered data
function updateTransactionTotals(filteredRows = null) {
  updateTransactionTotalsCore(masterTransactionsTable, filteredRows);
}

// Update budget totals in toolbar based on current filtered data
function updateBudgetTotals(filteredRows = null) {
  updateBudgetTotalsCore(masterBudgetTable, filteredRows);
}

function getFilteredProjections() {
  return getFilteredProjectionsCore({
    currentScenario,
    projectionsAccountFilterId,
    projectionPeriod,
    projectionPeriods
  });
}

function updateProjectionTotals(container, projections = null) {
  const data = projections || getFilteredProjections();
  updateProjectionTotalsCore(container, data);
}

async function setCurrentScenarioById(scenarioId) {
  const idNum = scenarioId != null ? Number(scenarioId) : null;
  if (!Number.isFinite(idNum)) return;
  return runPlanningNavigation(async (isCurrentNavigation) => {
    const next = await getScenario(idNum);
    if (!next || !isCurrentNavigation()) return;

    currentScenario = next;
    // Reset all filter state across contexts
    // Transactions context
    transactionsAccountFilterId = null;
    transactionsAccountScope = '';
    transactionsStatusFilter = '';
    actualPeriod = null;
    transactionsGroupBy = '';
    transactionsAllPeriodsExpanded = false;
    // Budget context
    budgetAccountFilterId = null;
    budgetAccountScope = '';
    budgetStatusFilter = '';
    budgetHistoryFilter = '';
    budgetExceptionFilter = '';
    budgetPeriod = null;
    budgetGroupBy = '';
    // Projections context
    projectionsAccountFilterId = null;
    projectionPeriod = null;
    projectionsGroupBy = '';
    // Clear computed period lists so each grid recomputes from the new scenario's date window.
    // Period TYPES are preserved (user preference), but period arrays must be invalidated.
    transactionsPeriods = [];
    budgetPeriods = [];
    projectionPeriods = [];
    restorePlanActualsWorkspace(currentScenario);

    await patchUiState({
      lastScenarioId: currentScenario.id,
      lastScenarioVersion: currentScenario.version
    });
    if (!isCurrentNavigation()) return;

    await loadScenarioData();
    if (isCurrentNavigation()) {
      requestStaleProjectionRefresh(currentScenario);
    }
  }, {
    lane: 'scenario',
    reason: `scenario ${idNum}`
  });
}

function resetScenarioScopedCaches() {
  transactionsAccountFilterId = null;
  transactionsAccountScope = '';
  transactionsStatusFilter = '';
  actualPeriod = null;
  transactionsGroupBy = '';
  transactionsAllPeriodsExpanded = false;
  budgetAccountFilterId = null;
  budgetAccountScope = '';
  budgetStatusFilter = '';
  budgetHistoryFilter = '';
  budgetExceptionFilter = '';
  budgetPeriod = null;
  budgetGroupBy = '';
  projectionsAccountFilterId = null;
  projectionPeriod = null;
  projectionsGroupBy = '';
  transactionsPeriods = [];
  budgetPeriods = [];
  projectionPeriods = [];
  summaryCardsAccountTypeFilter = 'All';
  generalSummaryScope = '';
  generalSummaryAccountId = 0;
  fundSummaryScope = 'All';
}

async function clearCurrentScenario() {
  return runPlanningNavigation(async (isCurrentNavigation) => {
    currentScenario = null;
    resetScenarioScopedCaches();
    // Rendering an empty cache is not a local edit. A cloud revision may
    // still restore the last selected scenario when sign-in finishes.
    if (!isCurrentNavigation()) return;
    await loadScenarioData();
  }, {
    lane: 'scenario',
    reason: 'no scenarios available'
  });
}

function requestStaleProjectionRefresh(scenario) {
  const config = getScenarioTimeframe(scenario);
  const isStale = scenario?.projection?.stale === true ||
    Boolean(scenario?.projection?.staleAt);
  if (!isStale || !config.startDate || !config.endDate) return;
  document.dispatchEvent(new CustomEvent('forecast:planChanged', {
    detail: {
      scenarioId: Number(scenario.id),
      reason: 'Persisted stale projection'
    }
  }));
}

async function buildScenarioGrid(container) {
  try {
    const pad2 = (n) => String(n).padStart(2, '0');

    const parseDateOnlySafe = (value) => {
      if (!value || typeof value !== 'string') return null;
      const d = new Date(`${value}T00:00:00`);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const startOfYear = (year) => new Date(year, 0, 1);
    const endOfYear = (year) => new Date(year, 11, 31);

    const startOfQuarter = (year, quarter) => new Date(year, (quarter - 1) * 3, 1);
    const endOfQuarter = (year, quarter) => new Date(year, quarter * 3, 0);

    const startOfMonth = (year, month1Based) => new Date(year, month1Based - 1, 1);
    const endOfMonth = (year, month1Based) => new Date(year, month1Based, 0);

    const previousOrSameMonday = (date) => {
      const d = new Date(date);
      const day = d.getDay();
      const diff = (day + 6) % 7; // Mon=0 ... Sun=6
      d.setDate(d.getDate() - diff);
      d.setHours(0, 0, 0, 0);
      return d;
    };

    const startOfWeekMonday = (date) => previousOrSameMonday(date);
    const endOfWeekSunday = (date) => {
      const monday = previousOrSameMonday(date);
      const sunday = new Date(monday);
      sunday.setDate(sunday.getDate() + 6);
      return sunday;
    };

    const getPeriodTypeName = (rowData) => {
      const p = rowData?.projectionPeriod;
      if (!p) return null;
      if (typeof p === 'string') return p;
      if (typeof p === 'number') {
        const found = lookupData.periodTypes.find((pt) => pt.id === p);
        return found?.name || null;
      }
      return p?.name || null;
    };

    const getOptionYearBounds = (rowData) => {
      const now = new Date();
      const currentYear = now.getFullYear();
      const start = parseDateOnlySafe(rowData?.startDate);
      const end = parseDateOnlySafe(rowData?.endDate);
      const years = [
        currentYear - 5,
        currentYear + 5,
        start ? start.getFullYear() : currentYear,
        end ? end.getFullYear() : currentYear
      ];
      const minYear = Math.min(...years);
      const maxYear = Math.max(...years);
      return { minYear, maxYear };
    };

    const parseIsoWeekInput = (value) => {
      if (!value || typeof value !== 'string') return null;
      const match = value.match(/^(\d{4})-W(\d{2})$/);
      if (!match) return null;
      const year = Number(match[1]);
      const week = Number(match[2]);
      if (!Number.isFinite(year) || !Number.isFinite(week)) return null;
      if (week < 1 || week > 53) return null;
      return { year, week };
    };

    const getIsoWeekStartMonday = (isoYear, isoWeek) => {
      // ISO week 1 is the week containing Jan 4. Weeks start on Monday.
      const jan4 = new Date(Date.UTC(isoYear, 0, 4));
      const jan4Day = jan4.getUTCDay() || 7; // 1..7 (Mon..Sun)
      const mondayWeek1 = new Date(jan4);
      mondayWeek1.setUTCDate(jan4.getUTCDate() - (jan4Day - 1));
      const monday = new Date(mondayWeek1);
      monday.setUTCDate(mondayWeek1.getUTCDate() + (isoWeek - 1) * 7);
      return new Date(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate());
    };

    const getIsoWeekInputValue = (date) => {
      // Returns YYYY-Www for the ISO week containing `date`.
      const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
      const day = d.getUTCDay() || 7;
      d.setUTCDate(d.getUTCDate() + 4 - day); // shift to Thursday
      const isoYear = d.getUTCFullYear();
      const yearStart = new Date(Date.UTC(isoYear, 0, 1));
      const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
      return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
    };

    const createScenarioBoundaryEditor = (mode) => {
      return function(cell, onRendered, success, cancel) {
        const rowData = cell.getRow().getData();
        const periodType = getPeriodTypeName(rowData);
        if (!periodType) {
          cancel();
          return;
        }

        const currentRaw = cell.getValue();
        const currentDate = parseDateOnlySafe(currentRaw);
        const now = new Date();
        const currentYear = (currentDate || now).getFullYear();

        const input = document.createElement('input');
        input.style.width = '100%';
        input.style.boxSizing = 'border-box';
        input.className = 'tabulator-editing';

        const { minYear, maxYear } = getOptionYearBounds(rowData);

        if (periodType === 'Week') {
          input.type = 'week';
          const base = currentDate || new Date(currentYear, 0, 1);
          input.value = getIsoWeekInputValue(base);
        } else if (periodType === 'Quarter') {
          // Use the same native month picker UI as Month, but restrict selection to quarter-start months.
          // Many browsers honor step for month inputs.
          input.type = 'month';
          input.step = '3';
          input.min = `${minYear}-01`;
          input.max = `${maxYear}-10`;

          const base = currentDate || (mode === 'start' ? startOfYear(currentYear) : endOfYear(currentYear));
          const quarterStartMonth = Math.floor(base.getMonth() / 3) * 3 + 1; // 1,4,7,10
          input.value = `${base.getFullYear()}-${pad2(quarterStartMonth)}`;
        } else if (periodType === 'Month') {
          input.type = 'month';
          const base = currentDate || (mode === 'start' ? startOfYear(currentYear) : endOfYear(currentYear));
          input.value = `${base.getFullYear()}-${pad2(base.getMonth() + 1)}`;
        } else if (periodType === 'Year') {
          // Use the same native month picker UI, but restrict to January so it behaves like a year picker.
          input.type = 'month';
          input.step = '12';
          input.min = `${minYear}-01`;
          input.max = `${maxYear}-01`;
          input.value = `${currentYear}-01`;
        } else {
          // Day (and any unknown types) use a standard date picker.
          input.type = 'date';
          const fallback = mode === 'start' ? formatDateOnly(startOfYear(currentYear)) : formatDateOnly(endOfYear(currentYear));
          input.value = typeof currentRaw === 'string' && currentRaw ? currentRaw : fallback;
        }

        const commit = () => {
          try {
            if (periodType === 'Week') {
              const parsed = parseIsoWeekInput(input.value);
              if (!parsed) {
                cancel();
                return;
              }
              const monday = getIsoWeekStartMonday(parsed.year, parsed.week);
              const boundary = mode === 'start' ? monday : new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
              success(formatDateOnly(boundary));
              return;
            }

            if (periodType === 'Month') {
              const match = String(input.value || '').match(/^(\d{4})-(\d{2})$/);
              if (!match) {
                cancel();
                return;
              }
              const year = Number(match[1]);
              const month = Number(match[2]);
              if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
                cancel();
                return;
              }
              const boundary = mode === 'start' ? startOfMonth(year, month) : endOfMonth(year, month);
              success(formatDateOnly(boundary));
              return;
            }

            if (periodType === 'Quarter') {
              const match = String(input.value || '').match(/^(\d{4})-(\d{2})$/);
              if (!match) {
                cancel();
                return;
              }
              const year = Number(match[1]);
              const month = Number(match[2]);
              if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
                cancel();
                return;
              }
              if (year < minYear || year > maxYear) {
                cancel();
                return;
              }
              const quarter = Math.floor((month - 1) / 3) + 1;
              const boundary = mode === 'start' ? startOfQuarter(year, quarter) : endOfQuarter(year, quarter);
              success(formatDateOnly(boundary));
              return;
            }

            if (periodType === 'Year') {
              const match = String(input.value || '').match(/^(\d{4})-(\d{2})$/);
              if (!match) {
                cancel();
                return;
              }
              const year = Number(match[1]);
              if (!Number.isFinite(year)) {
                cancel();
                return;
              }
              if (year < minYear || year > maxYear) {
                cancel();
                return;
              }
              const boundary = mode === 'start' ? startOfYear(year) : endOfYear(year);
              success(formatDateOnly(boundary));
              return;
            }

            // Day
            if (!input.value) {
              cancel();
              return;
            }
            success(input.value);
          } catch (err) {
            cancel();
          }
        };

        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') cancel();
        });

        input.addEventListener('blur', commit);

        onRendered(() => {
          input.focus();
          try { input.select(); } catch (e) { /* noop */ }
        });

        return input;
      };
    };

    const formatPeriodLabel = (dateOnly, periodType, mode) => {
      const d = parseDateOnlySafe(dateOnly);
      if (!d || !periodType) return dateOnly || '';

      if (periodType === 'Year') return String(d.getFullYear());
      if (periodType === 'Quarter') return `${d.getFullYear()} Q${Math.floor(d.getMonth() / 3) + 1}`;
      if (periodType === 'Month') return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
      if (periodType === 'Week') {
        const monday = mode === 'start' ? startOfWeekMonday(d) : startOfWeekMonday(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 6));
        return `Week of ${formatDateOnly(monday)}`;
      }
      return formatDateOnly(d);
    };

    const snapToPeriodBoundary = (dateOnly, periodType, mode) => {
      const d = parseDateOnlySafe(dateOnly);
      if (!d || !periodType) return dateOnly;

      if (periodType === 'Year') {
        return formatDateOnly(mode === 'start' ? startOfYear(d.getFullYear()) : endOfYear(d.getFullYear()));
      }
      if (periodType === 'Quarter') {
        const q = Math.floor(d.getMonth() / 3) + 1;
        return formatDateOnly(mode === 'start' ? startOfQuarter(d.getFullYear(), q) : endOfQuarter(d.getFullYear(), q));
      }
      if (periodType === 'Month') {
        const m = d.getMonth() + 1;
        return formatDateOnly(mode === 'start' ? startOfMonth(d.getFullYear(), m) : endOfMonth(d.getFullYear(), m));
      }
      if (periodType === 'Week') {
        return formatDateOnly(mode === 'start' ? startOfWeekMonday(d) : endOfWeekSunday(d));
      }
      // Day
      return formatDateOnly(d);
    };

    // Keep the scenario grid container stable to reduce scroll jumps.
    // Add button to the Scenarios section header (sibling of this container)
    const sidebarSection = container.closest('.sidebar-section');
    if (sidebarSection) {
      const sectionTitle = sidebarSection.querySelector('.sidebar-section-title');
      if (sectionTitle) {
        // Remove any existing button
        const existingBtn = sectionTitle.querySelector('.icon-btn');
        if (existingBtn) existingBtn.remove();

        const addScenarioBtn = document.createElement('button');
        addScenarioBtn.className = 'icon-btn';
        addScenarioBtn.textContent = '⊕';
        addScenarioBtn.title = 'Add New Scenario';
        addScenarioBtn.addEventListener('click', async () => {
          try {
            await ScenarioManager.create({
              name: 'New Scenario',
              description: ''
            });
            await buildScenarioGrid(container);
          } catch (err) {
            notifyError('Failed to create scenario: ' + (err?.message || 'Unknown error'));
          }
        });
        sectionTitle.appendChild(addScenarioBtn);
      }
    }

    // Create/reuse list container
    let listContainer = container.querySelector('#scenariosList');
    if (!listContainer) {
      listContainer = document.createElement('div');
      listContainer.id = 'scenariosList';
      listContainer.className = 'scenarios-list';
      window.add(container, listContainer);
    }

    // Load all scenarios
    const scenarios = await ScenarioManager.getAll();

    const selectedScenarioIdSnapshot = currentScenario?.id ?? null;

    // Clear and rebuild list
    listContainer.innerHTML = '';

    if (!scenarios || scenarios.length === 0) {
      const placeholder = document.createElement('div');
      placeholder.className = 'scenarios-list-placeholder';
      placeholder.textContent = 'No scenarios on this device. Sign in to Account & Cloud Save to recover saved scenarios, import a backup, or add a new scenario.';
      listContainer.appendChild(placeholder);
      await clearCurrentScenario();
    } else {
      scenarios.forEach((scenario) => {
        const item = document.createElement('div');
        item.className = 'grid-summary-card scenario-list-item';
        item.setAttribute('data-scenario-id', scenario.id);

        const content = document.createElement('div');
        content.className = 'grid-summary-content';
        
        const nameEl = document.createElement('div');
        nameEl.className = 'grid-summary-title';
        nameEl.textContent = scenario.name || 'Untitled';

        const descEl = document.createElement('div');
        descEl.className = 'grid-summary-meta';
        descEl.textContent = scenario.description || '';

        const timeframe = getScenarioTimeframe(scenario);
        const periodTypeLabel = ({ 1: 'Daily', 2: 'Weekly', 3: 'Monthly', 4: 'Quarterly', 5: 'Yearly' })[
          Number(timeframe.periodTypeId)
        ] || 'Monthly';
        const timeframeEl = document.createElement('div');
        timeframeEl.className = 'grid-summary-meta scenario-timeframe-summary';
        timeframeEl.textContent = `${timeframe.startDate} → ${timeframe.endDate} · ${periodTypeLabel}`;

        content.appendChild(nameEl);
        if (descEl.textContent) {
          content.appendChild(descEl);
        }
        content.appendChild(timeframeEl);

        const actions = document.createElement('div');
        actions.className = 'grid-summary-actions';

        const timeframeBtn = document.createElement('button');
        timeframeBtn.className = 'icon-btn scenarios-list-timeframe';
        timeframeBtn.title = 'Set scenario timeframe';
        timeframeBtn.setAttribute('aria-label', 'Set scenario timeframe');
        timeframeBtn.textContent = '⊞';
        timeframeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openTimeframeModal({
            title: `Set Scenario Timeframe · ${scenario.name || 'Untitled'}`,
            showPeriodType: true,
            defaultPeriodTypeId: timeframe.periodTypeId || 3,
            defaultStartDate: timeframe.startDate,
            defaultEndDate: timeframe.endDate,
            confirmTitle: 'Save scenario timeframe',
            onConfirm: async ({ startDate, endDate, periodTypeId }) => {
              try {
                timeframeBtn.disabled = true;
                await generateProjections(scenario.id, { startDate, endDate, periodTypeId });
                const refreshed = await getScenario(scenario.id);
                if (Number(currentScenario?.id) === Number(scenario.id)) {
                  currentScenario = refreshed;
                  transactionsPeriods = [];
                  budgetPeriods = [];
                  projectionPeriods = [];
                }
                await buildScenarioGrid(container);
                notifySuccess('Scenario timeframe updated.');
              } catch (err) {
                notifyError('Failed to update scenario timeframe: ' + (err?.message || 'Unknown error'));
              } finally {
                if (timeframeBtn.isConnected) timeframeBtn.disabled = false;
              }
            }
          });
        });

        const dupBtn = document.createElement('button');
        dupBtn.className = 'icon-btn scenarios-list-dup';
        dupBtn.title = 'Duplicate Scenario';
        dupBtn.innerHTML = '⧉';
        dupBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            await ScenarioManager.duplicate(scenario.id);
            await buildScenarioGrid(container);
          } catch (err) {
            notifyError('Failed to duplicate scenario: ' + (err?.message || 'Unknown error'));
          }
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'icon-btn scenarios-list-del';
        delBtn.title = 'Delete Scenario';
        delBtn.innerHTML = '⨉';
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (await confirmDialog(`Delete scenario: ${scenario.name}?`)) {
            try {
              await ScenarioManager.remove(scenario.id);
              await buildScenarioGrid(container);
            } catch (err) {
              notifyError('Failed to delete scenario: ' + (err?.message || 'Unknown error'));
            }
          }
        });

        actions.appendChild(timeframeBtn);
        actions.appendChild(dupBtn);
        actions.appendChild(delBtn);

        // Edit form - same pattern as account-card and grid-summary-card
        const form = document.createElement('div');
        form.className = 'grid-summary-form';
        form.style.display = 'none';

        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'grid-summary-input';
        nameInput.value = scenario.name || '';
        nameInput.placeholder = 'Scenario name';

        const descInput = document.createElement('input');
        descInput.type = 'text';
        descInput.className = 'grid-summary-input';
        descInput.value = scenario.description || '';
        descInput.placeholder = 'Description (optional)';

        const addFormField = (label, inputEl) => {
          const field = document.createElement('div');
          field.className = 'grid-summary-field';
          const labelEl = document.createElement('label');
          labelEl.className = 'grid-summary-label';
          labelEl.textContent = label;
          field.appendChild(labelEl);
          field.appendChild(inputEl);
          form.appendChild(field);
        };

        addFormField('Name', nameInput);
        addFormField('Description', descInput);

        const enterEdit = () => {
          form.style.display = 'grid';
          content.style.display = 'none';
          actions.style.display = 'none';
          nameInput.focus();
        };

        const exitEdit = () => {
          form.style.display = 'none';
          content.style.display = 'block';
          actions.style.display = 'flex';
        };

        const doSave = async () => {
          const nextName = nameInput.value.trim() || 'Untitled';
          const nextDesc = descInput.value.trim() || null;
          try {
            await ScenarioManager.update(scenario.id, { name: nextName, description: nextDesc });
            scenario.name = nextName;
            scenario.description = nextDesc;
            nameEl.textContent = nextName;
            descEl.textContent = nextDesc || '';
            if (descEl.textContent && !content.contains(descEl)) {
              content.appendChild(descEl);
            } else if (!descEl.textContent && content.contains(descEl)) {
              content.removeChild(descEl);
            }
            if (currentScenario && Number(currentScenario.id) === Number(scenario.id)) {
              currentScenario = { ...currentScenario, name: nextName, description: nextDesc };
            }
            exitEdit();
          } catch (err) {
            notifyError('Failed to update scenario: ' + (err?.message || 'Unknown error'));
          }
        };

        form.addEventListener('focusout', async (e) => {
          if (!form.contains(e.relatedTarget)) {
            await doSave();
          }
        });

        item.appendChild(content);
        item.appendChild(actions);
        item.appendChild(form);

        // Handle selection - click selects; click again on selected item enters edit mode
        item.addEventListener('click', async (e) => {
          if (form.style.display === 'grid') return;
          if (e.target.closest('.icon-btn')) return;

          if (item.classList.contains('selected')) {
            enterEdit();
            return;
          }

          // Update UI selection
          listContainer.querySelectorAll('.scenario-list-item').forEach(el => {
            el.classList.remove('selected');
          });
          item.classList.add('selected');

          // Update current scenario
          try {
            await setCurrentScenarioById(scenario.id);
          } catch (err) {
            logger.error('[ScenarioList] selection handler failed:', err);
          }
        });

        listContainer.appendChild(item);
      });
    }

    // Re-establish selection
    const persistedScenarioId = uiState?.lastScenarioId ?? null;
    let desiredScenarioId =
      selectedScenarioIdSnapshot != null ? selectedScenarioIdSnapshot : (persistedScenarioId != null ? persistedScenarioId : null);

    if (desiredScenarioId != null) {
      const match = (scenarios || []).find((s) => Number(s.id) === Number(desiredScenarioId)) || null;
      if (!match) {
        desiredScenarioId = null;
      }
    }

    if (desiredScenarioId == null && (scenarios || []).length > 0) {
      desiredScenarioId = scenarios[0].id;
    }

    if (desiredScenarioId != null) {
      await setCurrentScenarioById(desiredScenarioId);
      const selectedItem = listContainer.querySelector(`[data-scenario-id="${desiredScenarioId}"]`);
      if (selectedItem) {
        selectedItem.classList.add('selected');
      }
    }
  } catch (err) {
    logger.error('[ScenarioGrid] failed to render', err);
  }
}

/**
 * Load the Generate Plan section for Goal Workshop scenarios
 */
async function loadGeneratePlanSection(container) {
  const isRenderCurrent = capturePlanningRenderAuthority();
  return loadGeneratePlanSectionCore({
    container,
    scenarioState: {
      get: () => currentScenario,
      set: setCurrentScenarioIfActive
    },
    workflowId: getWorkflowConfig()?.id,
    loadMasterTransactionsGrid: reloadActiveFinancialActivity,
    loadProjectionsSection,
    refreshAccounts: () => loadAccountsGrid(getEl('accountsTable')),
    isRenderCurrent,
    logger
  });
}

/**
 * Build accounts grid columns based on workflow configuration
 */
function buildAccountsGridColumns(lookupData, workflowConfig = null) {
  return buildAccountsGridColumnsCore({
    lookupData,
    workflowConfig,
    scenarioState: {
      get: () => currentScenario,
      set: setCurrentScenarioIfActive
    },
    reloadAccountsGrid: loadAccountsGrid,
    reloadMasterTransactionsGrid: reloadActiveFinancialActivity,
    logger
  });
}

// Load accounts grid
async function loadAccountsGrid(container) {
  return loadAccountsGridCore({
    container,
    scenarioState: {
      get: () => currentScenario,
      set: setCurrentScenarioIfActive
    },
    getWorkflowConfig,
    reloadMasterTransactionsGrid: reloadActiveFinancialActivity,
    logger
  });
}

document.addEventListener('forecast:editAccount', async event => {
  const { scenarioId, accountId, allocationId } = event.detail || {};
  if (Number(scenarioId) !== Number(currentScenario?.id)) return;
  try {
    await runPlanningNavigation(async isCurrent => {
      currentWorkflowId = 'accounts-detail';
      await patchUiState({ lastWorkflowId: currentWorkflowId });
      if (!isCurrent()) return;
      renderWorkflowNav(getEl('workflowNav'));
      await loadScenarioData();
      if (isCurrent()) await openAccountEditor(accountId, allocationId);
    }, { lane: 'workflow', reason: 'edit allocation account' });
  } catch (error) { notifyError(error.message); }
});

// Load master transactions grid (unified planned and actual)
async function loadMasterTransactionsGrid(
  container,
  { rulesOnly = false, presentation = null } = {}
) {
  const isRenderCurrent = capturePlanningRenderAuthority();
  return loadMasterTransactionsGridCore({
    container,
    scenarioState: {
      get: () => currentScenario,
      set: setCurrentScenarioIfActive
    },
    getWorkflowConfig: () => {
      const workflow = getWorkflowConfig();
      return rulesOnly
        ? {
            ...workflow,
            periodContext: presentation?.periodContext,
            appendPeriodControls: presentation?.appendPeriodControls,
            showPlannedTransactions: true,
            showActualTransactions: false,
            transactionsMode: presentation?.mode === 'detail'
              ? 'rules-detail'
              : 'summary',
            rulesOnly: true
          }
        : workflow;
    },
    state: {
      getTransactionsAccountFilterId: () => transactionsAccountFilterId,
      setTransactionsAccountFilterId: (nextId) => {
        transactionsAccountFilterId = nextId;
        if (rulesOnly) {
          patchPlanActualsWorkspace({ recurringAccountId: nextId });
        }
      },
      getTransactionsAccountScope: () => transactionsAccountScope,
      setTransactionsAccountScope: (nextScope) => {
        transactionsAccountScope = nextScope || '';
        if (rulesOnly) {
          patchPlanActualsWorkspace({
            recurringAccountScope: transactionsAccountScope
          });
        }
      },
      getActualPeriod: () => rulesOnly ? null : actualPeriod,
      setActualPeriod: (nextPeriod) => {
        if (!rulesOnly) actualPeriod = nextPeriod;
      },
      getActualPeriodType: () => actualPeriodType,
      setActualPeriodType: (nextType) => {
        actualPeriodType = nextType;
        const nextId = mapPeriodTypeNameToId(nextType) || 3;
        patchUiState({
          viewPeriodTypeIds: {
            ...(uiState?.viewPeriodTypeIds || {}),
            transactions: nextId
          }
        });
      },
      getTransactionsPeriods: () => transactionsPeriods,
      setTransactionsPeriods: (nextPeriods) => {
        transactionsPeriods = nextPeriods;
      },
      getStatusFilter: () => transactionsStatusFilter,
      setStatusFilter: (nextStatus) => {
        transactionsStatusFilter = nextStatus;
      },
      getGroupBy: () => transactionsGroupBy,
      setGroupBy: (nextField) => {
        transactionsGroupBy = nextField;
        if (rulesOnly) {
          patchPlanActualsWorkspace({ recurringGroupBy: nextField || '' });
        }
      },
      getAllPeriodsExpanded: () => transactionsAllPeriodsExpanded,
      setAllPeriodsExpanded: (nextFlag) => {
        transactionsAllPeriodsExpanded = nextFlag;
      },
      getPlanActualsWorkspace: () => getPlanActualsWorkspace(),
      patchPlanActualsWorkspace: (partial) => patchPlanActualsWorkspace(partial)
    },
    tables: {
      getMasterTransactionsTable: () => masterTransactionsTable,
      setMasterTransactionsTable: (nextTable) => {
        masterTransactionsTable = nextTable;
      },
      getMasterBudgetTable: () => masterBudgetTable
    },
    callbacks: {
      updateTransactionTotals,
      updateBudgetTotals,
      loadProjectionsSection: (...args) => (
        isRenderCurrent() ? loadProjectionsSection(...args) : Promise.resolve()
      ),
      refreshSummaryCards: (...args) => (
        isRenderCurrent() ? refreshSummaryCards(...args) : Promise.resolve()
      ),
      isRenderCurrent,
      getEl
    },
    logger
  });
}

async function renderActiveFinancialActivity() {
  const activity = getActivityConfig();
  if (activity?.surface === 'planActuals') {
    const container = getEl('budgetTable');
    if (container) return loadBudgetGrid(container);
    return;
  }
  if (activity?.surface === 'transactions') {
    const container = getEl('transactionsTable');
    if (container) return loadMasterTransactionsGrid(container);
  }
}

function isPlanningRefreshCurrent(request) {
  return (
    request?.generation === planningRefreshGeneration &&
    Number(currentScenario?.id || 0) === Number(request?.scenarioId || 0)
  );
}

async function applyPlanningRefresh(request) {
  const refreshed = await getScenario(request.scenarioId);
  if (!refreshed || !isPlanningRefreshCurrent(request)) return;

  currentScenario = refreshed;

  if (request.refreshActivity) {
    await renderActiveFinancialActivity();
    if (!isPlanningRefreshCurrent(request)) return;
  }

  if (request.includeGeneratePlan && getWorkflowConfig()?.showGeneratePlan) {
    const generatePlanContainer = getEl('generatePlanContent');
    if (generatePlanContainer) {
      await loadGeneratePlanSection(generatePlanContainer);
      if (!isPlanningRefreshCurrent(request)) return;
    }
  }

  if (request.includeProjections && getWorkflowConfig()?.showProjections) {
    const projectionsContainer = getEl('projectionsContent');
    if (projectionsContainer) {
      await loadProjectionsSection(projectionsContainer);
      if (!isPlanningRefreshCurrent(request)) return;
    }
  }

  if (request.includeSummary) {
    await refreshSummaryCards();
  }
}

async function drainPlanningRefreshes() {
  // Manager events are dispatched before their caller resumes. Waiting one
  // turn lets the caller finish setting editor state and coalesces any legacy
  // callback/event pair into one authoritative refresh.
  await new Promise((resolve) => setTimeout(resolve, 0));

  while (pendingPlanningRefresh) {
    const request = pendingPlanningRefresh;
    pendingPlanningRefresh = null;
    activePlanningRefresh = request;
    try {
      await applyPlanningRefresh(request);
    } catch (error) {
      logger.error(
        `[PlanningRefresh] Failed to refresh after ${request.reason || 'a planning change'}:`,
        error
      );
    } finally {
      if (activePlanningRefresh === request) {
        activePlanningRefresh = null;
      }
    }
  }
}

function ensurePlanningRefreshDrain() {
  // A refresh requested from inside (or while waiting behind) navigation must
  // stay pending until every queued navigation has finished. Starting its
  // drain here would deadlock with runPlanningNavigation's pre-action refresh
  // barrier, which intentionally waits for drains that predate navigation.
  if (planningNavigationPendingCount > 0) {
    return planningNavigationIdlePromise.then(() => ensurePlanningRefreshDrain());
  }

  if (!planningRefreshDrainPromise) {
    planningRefreshDrainPromise = drainPlanningRefreshes().finally(() => {
      planningRefreshDrainPromise = null;
      if (pendingPlanningRefresh) {
        return ensurePlanningRefreshDrain();
      }
      return undefined;
    });
  }
  return planningRefreshDrainPromise;
}

function requestPlanningRefresh({
  scenarioId = currentScenario?.id,
  refreshActivity = true,
  includeGeneratePlan = false,
  includeProjections = false,
  includeSummary = false,
  reason = ''
} = {}) {
  const normalizedScenarioId = Number(scenarioId || 0);
  if (!normalizedScenarioId) return Promise.resolve();

  const generation = ++planningRefreshGeneration;
  const carry = (
    Number(pendingPlanningRefresh?.scenarioId || 0) === normalizedScenarioId
      ? pendingPlanningRefresh
      : (
          Number(activePlanningRefresh?.scenarioId || 0) === normalizedScenarioId
            ? activePlanningRefresh
            : null
        )
  );
  pendingPlanningRefresh = {
    generation,
    scenarioId: normalizedScenarioId,
    refreshActivity: Boolean(refreshActivity || carry?.refreshActivity),
    includeGeneratePlan: Boolean(includeGeneratePlan || carry?.includeGeneratePlan),
    includeProjections: Boolean(includeProjections || carry?.includeProjections),
    includeSummary: Boolean(includeSummary || carry?.includeSummary),
    reason: reason || carry?.reason || 'a planning change'
  };

  return ensurePlanningRefreshDrain();
}

function invalidatePlanningRefreshesForNavigation() {
  planningRefreshGeneration += 1;
  pendingPlanningRefresh = null;
}

async function awaitPlanningRefreshNavigationBarrier() {
  invalidatePlanningRefreshesForNavigation();

  while (planningRefreshDrainPromise) {
    const inFlightDrain = planningRefreshDrainPromise;
    try {
      await inFlightDrain;
    } catch (error) {
      logger.error('[PlanningRefresh] Navigation barrier drain failed:', error);
    }
    // A request may have arrived while the previous render was unwinding.
    // Invalidate it before checking whether another drain must be awaited.
    invalidatePlanningRefreshesForNavigation();
  }
}

function runPlanningNavigation(
  action,
  {
    lane,
    reason = 'planning navigation'
  } = {}
) {
  if (!Object.prototype.hasOwnProperty.call(planningNavigationGenerations, lane)) {
    throw new Error(`Unknown planning navigation lane: ${lane}`);
  }
  const navigationGeneration = ++planningNavigationGenerations[lane];
  planningNavigationPendingCount += 1;
  if (planningNavigationPendingCount === 1) {
    planningNavigationIdlePromise = new Promise((resolve) => {
      resolvePlanningNavigationIdle = resolve;
    });
  }

  // Invalidate synchronously so an already-running refresh cannot remain
  // authoritative while this navigation waits its turn.
  invalidatePlanningRefreshesForNavigation();

  const operation = planningNavigationTail.then(async () => {
    await awaitPlanningRefreshNavigationBarrier();
    if (navigationGeneration !== planningNavigationGenerations[lane]) return false;

    const isCurrentNavigation = () => (
      navigationGeneration === planningNavigationGenerations[lane]
    );
    await action(isCurrentNavigation);
    return isCurrentNavigation();
  });

  const trackedOperation = operation.finally(() => {
    planningNavigationPendingCount = Math.max(0, planningNavigationPendingCount - 1);
    if (planningNavigationPendingCount === 0) {
      const resolveIdle = resolvePlanningNavigationIdle;
      resolvePlanningNavigationIdle = null;
      resolveIdle?.();
    }
  });

  // Keep later navigations serial even when the caller handles an error.
  planningNavigationTail = trackedOperation.catch((error) => {
    logger.error(`[PlanningNavigation] Failed during ${reason}:`, error);
  });
  return trackedOperation;
}

function capturePlanningRenderAuthority() {
  const scenarioId = Number(currentScenario?.id || 0);
  const workflowId = getWorkflowConfig()?.id || null;
  const scenarioGeneration = planningNavigationGenerations.scenario;
  const workflowGeneration = planningNavigationGenerations.workflow;

  return () => (
    Number(currentScenario?.id || 0) === scenarioId &&
    (getWorkflowConfig()?.id || null) === workflowId &&
    planningNavigationGenerations.scenario === scenarioGeneration &&
    planningNavigationGenerations.workflow === workflowGeneration
  );
}

async function reloadActiveFinancialActivity() {
  return requestPlanningRefresh({
    scenarioId: currentScenario?.id,
    refreshActivity: true,
    reason: 'an activity callback'
  });
}

function renderActiveBudgetReviewReminders() {
  const container = getEl('dashboardReviewReminders');
  const controls = getEl('dashboardReviewReminderSection')
    ?.querySelector('.dashboard-review-reminder-controls');
  if (!container || !controls) return;
  controls.querySelector('.scenario-notes-open')?.remove();

  if (!currentScenario) {
    controls.querySelector('.budget-review-reminder-add')?.remove();
    container.replaceChildren();
    container.hidden = true;
    return;
  }

  const refreshScenarioAndReminders = async () => {
    const refreshed = await getScenario(currentScenario.id);
    if (!refreshed || Number(refreshed.id) !== Number(currentScenario?.id)) return;
    currentScenario = refreshed;
    renderActiveBudgetReviewReminders();
  };

  const openReminderEditor = (reminder = null) => {
    openBudgetReviewReminderModal({
      reminder,
      onSave: async (values) => {
        if (reminder) {
          await ScenarioManager.updateReviewReminder(currentScenario.id, reminder.id, values);
          notifySuccess('Review reminder updated.');
        } else {
          await ScenarioManager.addReviewReminder(currentScenario.id, values);
          notifySuccess('Review reminder pinned.');
        }
        await refreshScenarioAndReminders();
      }
    });
  };

  renderBudgetReviewReminders({
    container,
    controls,
    reminders: currentScenario.reviewReminders || [],
    onAdd: () => openReminderEditor(),
    onEdit: (reminder) => openReminderEditor(reminder),
    onComplete: async (reminder) => {
      if (!await confirmDialog('Mark this review reminder done?')) return;
      try {
        await ScenarioManager.removeReviewReminder(currentScenario.id, reminder.id);
        await refreshScenarioAndReminders();
        notifySuccess('Review reminder completed.');
      } catch (err) {
        notifyError('Failed to complete reminder: ' + (err?.message || 'Unknown error'));
      }
    }
  });
  const notes = document.createElement('button');
  notes.type = 'button'; notes.className = 'icon-btn scenario-notes-open';
  notes.textContent = `Notes (${currentScenario.notes?.length || 0})`;
  notes.setAttribute('aria-label', 'Scenario working notes');
  notes.addEventListener('click', () => openScenarioNotes({ scenarioId: currentScenario.id })
    .catch(error => notifyError(error.message)));
  controls.append(notes);
}

window.addEventListener('scenario:notesChanged', async event => {
  if (Number(event.detail?.scenarioId) !== Number(currentScenario?.id)) return;
  const refreshed = await getScenario(currentScenario.id);
  if (Number(refreshed?.id) !== Number(currentScenario?.id)) return;
  currentScenario.notes = refreshed.notes;
  renderActiveBudgetReviewReminders();
});

// Load budget grid
async function loadBudgetGrid(container) {
  const isRenderCurrent = capturePlanningRenderAuthority();
  const workflow = getWorkflowConfig();
  const activity = getActivityConfig(workflow) || {};
  const presentation = {
    mode: activity.presentation || (workflow?.budgetMode === 'detail' ? 'detail' : 'summary'),
    contextKey: workflow?.id || 'plan-actuals',
    defaultView: activity.defaultView || 'period'
  };

  const result = await loadPlanActualsGridCore({
    container,
    scenarioState: {
      get: () => currentScenario,
      set: setCurrentScenarioIfActive
    },
    state: {
      getBudgetAccountFilterId: () => budgetAccountFilterId,
      setBudgetAccountFilterId: (nextId) => {
        budgetAccountFilterId = nextId;
        patchPlanActualsWorkspace({ accountId: nextId });
      },
      getBudgetAccountScope: () => budgetAccountScope,
      setBudgetAccountScope: (nextScope) => {
        budgetAccountScope = nextScope || '';
        patchPlanActualsWorkspace({ accountScope: budgetAccountScope });
      },
      getBudgetStatusFilter: () => budgetStatusFilter,
      setBudgetStatusFilter: (nextStatus) => {
        budgetStatusFilter = nextStatus;
        patchPlanActualsWorkspace({ statusFilter: nextStatus || '' });
      },
      getBudgetHistoryFilter: () => budgetHistoryFilter,
      setBudgetHistoryFilter: (nextHistory) => {
        budgetHistoryFilter = nextHistory;
        patchPlanActualsWorkspace({ historyFilter: nextHistory || '' });
      },
      getBudgetExceptionFilter: () => budgetExceptionFilter,
      setBudgetExceptionFilter: (value) => {
        budgetExceptionFilter = value || '';
        patchPlanActualsWorkspace({ exceptionFilter: budgetExceptionFilter });
      },
      getBudgetPeriod: () => budgetPeriod,
      setBudgetPeriod: (nextPeriod) => {
        budgetPeriod = nextPeriod;
        patchPlanActualsWorkspace({ periodId: nextPeriod });
      },
      getBudgetPeriodType: () => budgetPeriodType,
      setBudgetPeriodType: (nextType) => {
        budgetPeriodType = nextType;
        const nextId = mapPeriodTypeNameToId(nextType) || 3;
        patchPlanActualsWorkspace({
          periodTypeId: nextId,
          periodId: null
        });
        patchUiState({
          viewPeriodTypeIds: {
            ...(uiState?.viewPeriodTypeIds || {}),
            planActuals: nextId
          }
        });
      },
      getBudgetPeriods: () => budgetPeriods,
      setBudgetPeriods: (nextPeriods) => {
        budgetPeriods = nextPeriods;
      },
      getGroupBy: () => budgetGroupBy,
      setGroupBy: (nextField) => {
        budgetGroupBy = nextField;
        patchPlanActualsWorkspace({ groupBy: nextField || '' });
      },
      getSelectedVariant: (periodKey) => (
        getPlanActualsWorkspace()?.selectedVariantByPeriod?.[periodKey] || ''
      ),
      setSelectedVariant: (periodKey, variantId) => {
        const workspace = getPlanActualsWorkspace();
        const selectedVariantByPeriod = {
          ...(workspace.selectedVariantByPeriod || {})
        };
        if (variantId) selectedVariantByPeriod[periodKey] = String(variantId);
        else delete selectedVariantByPeriod[periodKey];
        patchPlanActualsWorkspace({ selectedVariantByPeriod });
      }
    },
    presentation,
    callbacks: {
      teardownRecurringView: teardownRecurringRulesDetailGrid,
      getPersistedView: () => (
        getPlanActualsWorkspace()?.viewByContext?.[presentation.contextKey] || null
      ),
      setPersistedView: (nextView) => {
        const workspace = getPlanActualsWorkspace();
        return patchPlanActualsWorkspace({
          viewByContext: {
            ...(workspace.viewByContext || {}),
            [presentation.contextKey]: nextView
          }
        });
      },
      loadRecurringView: (recurringContainer, recurringPresentation = presentation) => (
        isRenderCurrent()
          ? loadMasterTransactionsGrid(recurringContainer, {
              rulesOnly: true,
              presentation: recurringPresentation
            })
          : Promise.resolve()
      ),
      isRenderCurrent
    },
    logger
  });
  return result;
}

// Load debt summary cards (per-account + overall total)
async function loadDebtSummaryCards(container, options = {}) {
  if (!container) {
    return;
  }
  if (!currentScenario || !currentScenario.accounts) {
    container.innerHTML = '<div class="empty-message">No accounts added yet.</div>';
    return;
  }

  const accounts = currentScenario.accounts || [];
  const projections = getScenarioProjectionRows(currentScenario);
  if (!accounts.length) {
    container.innerHTML = '<div class="empty-message">No accounts added yet.</div>';
    return;
  }

  const scrollSnapshot = getPageScrollSnapshot();

  // The overall card lives alongside (rather than inside) the grouped cards.
  // Remove the previous render before handling filters or appending the next
  // one so repeated refreshes and filter changes remain idempotent.
  container.querySelectorAll(':scope > .overall-total').forEach((el) => el.remove());

  // Render account-type selector in filter modal
  let filterSelect = container.querySelector('#summary-cards-type-filter');
  if (!options.simple) {
    // Remove any old filter holder or toolbars
    container.querySelectorAll(':scope > .summary-filter-holder, :scope > .summary-cards-toolbar').forEach((el) => el.remove());
    if (!filterSelect) {
      container.innerHTML = '';

      // Create filter controls
      const typeSelect = document.createElement('select');
      typeSelect.id = 'summary-cards-type-filter';
      typeSelect.className = 'input-select control-select';
      ['All', 'Liability', 'Asset'].forEach((option) => {
        const opt = document.createElement('option');
        opt.value = option;
        opt.textContent = option;
        typeSelect.appendChild(opt);
      });

      typeSelect.addEventListener('change', () => {
        summaryCardsAccountTypeFilter = typeSelect.value;
        loadDebtSummaryCards(container, options);
      });

      // Create filter button and modal
      const filterButton = document.createElement('button');
      filterButton.type = 'button';
      filterButton.className = 'icon-btn';
      filterButton.title = 'Open filters';
      filterButton.textContent = '⚙';
      filterButton.setAttribute('aria-label', 'Filters');

      const filterModal = createFilterModal({
        id: 'debt-summary-filter-modal',
        title: 'Filter Debt Summary',
        trigger: filterButton,
        items: [
          { id: 'account-type', label: 'Account Type:', control: typeSelect }
        ]
      });

      // Create toolbar container
      const toolbar = document.createElement('div');
      toolbar.className = 'summary-filter-holder';
      toolbar.appendChild(filterButton);
      container.appendChild(toolbar);
      filterSelect = typeSelect;
    }

    if (filterSelect) {
      filterSelect.value = summaryCardsAccountTypeFilter;
    }
  }

  // Clear any previous empty message
  container.querySelectorAll(':scope > .empty-message').forEach((el) => el.remove());

  const getAccountTypeName = (account) => account?.type?.name || 'Unknown';
  const filteredAccounts = (summaryCardsAccountTypeFilter === 'All'
    ? accounts
    : accounts.filter(account => getAccountTypeName(account) === summaryCardsAccountTypeFilter))
    .filter(account => accountBehaviorAt(account, currentScenario.timeframe?.endDate || formatDateOnly(new Date())) !== 'virtual');

  if (!filteredAccounts.length) {
    let emptyMessage = container.querySelector(':scope > .empty-message');
    if (!emptyMessage) {
      emptyMessage = document.createElement('div');
      emptyMessage.className = 'empty-message';
      container.appendChild(emptyMessage);
    }
    emptyMessage.textContent = 'No accounts match this filter.';

    const existingGroups = container.querySelector(':scope > .summary-cards-groups');
    if (existingGroups) existingGroups.remove();

    restorePageScroll(scrollSnapshot);
    return;
  }

  // Create per-account cards
  let totalStarting = 0;
  let totalProjectedEnd = 0;
  let totalInterestEarned = 0;
  let totalInterestPaid = 0;

  const groupedAccounts = filteredAccounts.reduce((groups, account) => {
    const typeName = getAccountTypeName(account);
    if (!groups[typeName]) {
      groups[typeName] = [];
    }
    groups[typeName].push(account);
    return groups;
  }, {});

  const orderedGroupKeys = (() => {
    const preferredOrder = ['Liability', 'Asset'];
    const remaining = Object.keys(groupedAccounts).filter(key => !preferredOrder.includes(key)).sort();
    if (summaryCardsAccountTypeFilter !== 'All') {
      return Object.keys(groupedAccounts);
    }
    return [...preferredOrder.filter(key => groupedAccounts[key]), ...remaining];
  })();

  let groupWrapper = container.querySelector(':scope > .summary-cards-groups');
  if (!groupWrapper) {
    groupWrapper = document.createElement('div');
    groupWrapper.className = 'summary-cards-groups';
    container.appendChild(groupWrapper);
  }

  groupWrapper.innerHTML = '';

  for (const groupKey of orderedGroupKeys) {
    const groupContainer = document.createElement('div');
    groupContainer.className = 'summary-cards-group';

    const groupTitle = document.createElement('div');
    groupTitle.className = 'summary-cards-group-title';
    groupTitle.textContent = groupKey;
    groupContainer.appendChild(groupTitle);

    const grid = document.createElement('div');
    grid.className = 'summary-cards-grid';

    for (const account of groupedAccounts[groupKey]) {
    const startingBalance = account.startingBalance ?? 0;
    totalStarting += startingBalance;

    // Find projections for this account
    const accountProjections = projections ? projections.filter(p => p.accountId === account.id) : [];
    
    // Calculate metrics
    const projectedEnd = accountProjections.length ? (accountProjections[accountProjections.length - 1].balance || 0) : startingBalance;
    totalProjectedEnd += projectedEnd;

    // Sum interest earned and paid from projection records
    let interestEarned = 0;
    let interestPaid = 0;
    
    accountProjections.forEach(p => {
      const buckets = getProjectionInterestBuckets(p);
      interestEarned += buckets.earned;
      interestPaid += buckets.paidNegative;
    });
    
    totalInterestEarned += interestEarned;
    totalInterestPaid += interestPaid;

    // Find zero crossing date (when balance goes from negative to positive)
    let zeroCrossingDate = null;
    let previousBalance = startingBalance;
    for (const p of accountProjections) {
      const currentBalance = Number(p.balance || 0);
      if (previousBalance < 0 && currentBalance >= 0) {
        zeroCrossingDate = p.date;
        break;
      }
      previousBalance = currentBalance;
    }

    // Format values for display
    const startingStr = formatMoneyDisplay(startingBalance);
    const projectedStr = formatMoneyDisplay(projectedEnd);
    const interestEarnedStr = formatMoneyDisplay(interestEarned);
    const interestPaidStr = formatMoneyDisplay(interestPaid);
    const zeroCrossingStr = zeroCrossingDate ? formatDateOnly(parseDateOnly(zeroCrossingDate)) : 'N/A';

    // Create card
    const card = document.createElement('div');
    card.className = 'summary-card';
    card.innerHTML = `
      <div class="summary-card-title">${account.name || 'Unnamed'}</div>
      <div class="summary-card-row">
        <span class="label">Starting Balance:</span>
        <span class="value">${startingStr}</span>
      </div>
      <div class="summary-card-row">
        <span class="label">Projected End:</span>
        <span class="value">${projectedStr}</span>
      </div>
      <div class="summary-card-row">
        <span class="label">Interest Earned:</span>
        <span class="value interest-earned">${interestEarnedStr}</span>
      </div>
      <div class="summary-card-row">
        <span class="label">Interest Paid:</span>
        <span class="value interest-paid">${interestPaidStr}</span>
      </div>
      <div class="summary-card-row">
        <span class="label">Zero Date:</span>
        <span class="value">${zeroCrossingStr}</span>
      </div>
    `;
    grid.appendChild(card);
    }

    groupContainer.appendChild(grid);
    groupWrapper.appendChild(groupContainer);
  }

  // Create overall total card (only when multiple accounts exist)
  if (filteredAccounts.length > 1) {
    const interestDirection = Number(totalInterestEarned || 0) + Number(totalInterestPaid || 0);
    const totalCard = document.createElement('div');
    totalCard.className = 'summary-card overall-total';
    const rows = [
      renderSummaryMetric({
        label: 'Starting Balance:',
        valueHtml: formatMoneyDisplay(totalStarting),
        calc: 'Sum of starting balances for the currently selected/filtered accounts.',
        use: 'Baseline for repayment trajectory.',
        shows: 'Combined starting debt position.'
      }),
      renderSummaryMetric({
        label: 'Projected End:',
        valueHtml: formatMoneyDisplay(totalProjectedEnd),
        calc: 'Sum of each account’s last projected balance (falls back to starting balance if no projections).',
        use: 'Quick check of where balances land by the forecast end.',
        shows: 'Combined projected end balance across selected accounts.'
      }),
      renderSummaryMetric({
        label: 'Interest Earned:',
        valueHtml: formatMoneyDisplay(totalInterestEarned),
        valueClass: 'interest-earned',
        calc: 'Sum of positive `interest` values across projections for the selected accounts.',
        use: 'Spot interest income (e.g., offsetting positions).',
        shows: 'Total interest earned over the projection horizon.'
      }),
      renderSummaryMetric({
        label: 'Interest Paid:',
        valueHtml: formatMoneyDisplay(totalInterestPaid),
        valueClass: 'interest-paid',
        calc: 'Sum of negative `interest` values across projections for the selected accounts.',
        use: 'Understand interest cost of carrying debt.',
        shows: 'Total interest paid over the projection horizon.'
      }),
      renderSummaryMetric({
        label: 'Interest Direction:',
        valueHtml: formatMoneyDisplay(interestDirection),
        valueClass: interestDirection >= 0 ? 'interest-earned' : 'interest-paid',
        calc: 'Interest Earned + Interest Paid (net interest).',
        use: 'Single signal for whether interest is net positive or net negative.',
        shows: 'Net interest over the projection horizon.'
      }),
      renderSummaryMetric({
        label: 'Accounts:',
        valueHtml: String(filteredAccounts.length),
        calc: 'Count of accounts included after filters are applied.',
        use: 'Validate scope of this summary.',
        shows: 'Number of accounts included in totals.'
      })
    ];
    totalCard.innerHTML = `<div class="summary-card-title">OVERALL TOTAL</div>${rows.join('')}`;
    // Place overall total at the top of the summary container so it uses full width
    try {
      if (groupWrapper && groupWrapper.parentNode === container) {
        container.insertBefore(totalCard, groupWrapper);
      } else {
        container.appendChild(totalCard);
      }
    } catch (e) {
      groupWrapper.appendChild(totalCard);
    }
  }

  restorePageScroll(scrollSnapshot);
}

async function ensureFundSettingsInitialized() {
  const workflowConfig = getWorkflowConfig();
  if (!currentScenario || !isFundsWorkflow(workflowConfig)) {
    return;
  }

  const current = currentScenario?.fundSettings;
  const hasAutoDate = current && (current.automaticEffectiveDate === null || typeof current.automaticEffectiveDate === 'string');
  if (hasAutoDate) return;

  const nextFundSettings = {
    ...getDefaultFundSettings(),
    ...(current || {})
  };

  await ScenarioManager.update(currentScenario.id, { fundSettings: nextFundSettings });
  currentScenario = await getScenario(currentScenario.id);
}

async function loadFundsSummaryCards(container, options = {}) {
  if (!container) return;
  // Ensure local refs exist to avoid accidental global assignments
  let toolbar = null;
  let totalSharesInput = null;

  try {
    if (!currentScenario) {
      container.innerHTML = '';
      return;
    }

    await ensureFundSettingsInitialized();

  const lookupData = await loadLookup('lookup-data.json');
  const accountTypeNameById = new Map((lookupData?.accountTypes || []).map((t) => [Number(t.id), t.name]));
  const getAccountTypeId = (account) => {
    const raw = account?.type;
    if (raw && typeof raw === 'object') {
      const id = Number(raw?.id);
      return Number.isFinite(id) ? id : 0;
    }
    const id = Number(raw);
    return Number.isFinite(id) ? id : 0;
  };
  const getAccountTypeName = (account) => accountTypeNameById.get(getAccountTypeId(account)) || '';
  const scopeTypeId = (scopeName) => {
    if (!scopeName || scopeName === 'All') return 0;
    const found = (lookupData?.accountTypes || []).find((t) => t.name === scopeName);
    return found ? Number(found.id) : 0;
  };

  const projectionsIndex = buildProjectionsIndex(getScenarioProjectionRows(currentScenario));
  const scrollSnapshot = getPageScrollSnapshot();

  const accounts = currentScenario.accounts || [];
  const fundSettings = currentScenario.fundSettings || getDefaultFundSettings();

  // Ensure no stale grid toolbars remain for summary (we'll use header icon instead)
  container.querySelectorAll(':scope > .grid-toolbar, :scope > .summary-cards-toolbar').forEach((el) => el.remove());



  // No As-of date control.

  // totalSharesInput will be attached after we render the totals card below

  // Shares are always automatic; no share mode or manual share editing.

  const asOfDate = null;
  const { nav } = computeNav({ accounts, projectionsIndex, asOfDate: null });

  const equityAccounts = accounts.filter((a) => getAccountTypeId(a) === 3);
  const sharesReport = computeFixedSharesReport({ scenario: currentScenario, accounts, projectionsIndex, asOfDate, fundSettings });
  const sharesById = sharesReport.sharesById;

  const totalShares = Object.values(sharesById).reduce((sum, v) => sum + Number(v || 0), 0);
  const sharePrice = totalShares > 0 ? (nav / totalShares) : null;

  const investorTotals = computeContributionRedemptionTotals({
    scenario: currentScenario,
    accounts,
    asOfDate
  });

  // Clear any previous content below toolbar, but keep the toolbar itself stable.
  Array.from(container.children)
    .filter((child) => child !== toolbar)
    .forEach((child) => child.remove());

  const totalsCard = document.createElement('div');
  totalsCard.className = 'summary-card overall-total';
  {
    const rows = [
      renderSummaryMetric({
        label: 'Total shares:',
        valueHtml: `<input id="fund-total-shares" class="input control-input" type="number" step="0.0001" min="0" value="${Number.isFinite(totalShares) ? totalShares.toFixed(4) : ''}" />`,
        valueClass: 'neutral',
        calc: 'Computed from equity-account share allocations (can be overridden by the value you enter here).',
        use: 'Used as the denominator for ownership % and for share price.',
        shows: 'Total outstanding shares for the fund.'
      }),
      renderSummaryMetric({
        label: 'NAV:',
        valueHtml: formatMoneyDisplay(nav),
        calc: 'Net Asset Value across included accounts (assets minus liabilities).',
        use: 'Primary valuation snapshot for the fund.',
        shows: 'Total fund value at the current projection snapshot.'
      }),
      renderSummaryMetric({
        label: 'Share price:',
        valueHtml: sharePrice === null ? 'N/A' : formatMoneyDisplay(sharePrice),
        valueClass: 'neutral',
        calc: 'NAV ÷ Total shares (if total shares is > 0).',
        use: 'Convert investor shares into implied value.',
        shows: 'Value per share for the current snapshot.'
      }),
      renderSummaryMetric({
        label: 'Contributions:',
        valueHtml: formatMoneyDisplay(investorTotals.contributions),
        valueClass: 'positive',
        calc: 'Sum of contribution flows into the fund.',
        use: 'Track capital added by investors.',
        shows: 'Total contributed capital over the available history.'
      }),
      renderSummaryMetric({
        label: 'Redemptions:',
        valueHtml: formatMoneyDisplay(-Math.abs(investorTotals.redemptions || 0)),
        valueClass: 'negative',
        calc: 'Sum of redemption flows out of the fund.',
        use: 'Track withdrawals / capital returned.',
        shows: 'Total redeemed capital over the available history.'
      }),
      renderSummaryMetric({
        label: 'Net:',
        valueHtml: formatMoneyDisplay(investorTotals.net),
        valueClass: Number(investorTotals.net || 0) >= 0 ? 'positive' : 'negative',
        calc: 'Contributions + Redemptions (net investor flows).',
        use: 'Quick signal for net inflow vs outflow.',
        shows: 'Net capital movement from investors.'
      })
    ];
    totalsCard.innerHTML = `<div class="summary-card-title">FUND TOTALS</div>${rows.join('')}`;
  }
  container.appendChild(totalsCard);

  // Attach total shares input handler (moved into totals card)
  totalSharesInput = container.querySelector('#fund-total-shares');
  if (totalSharesInput) {
    const currentTotalShares = Number(fundSettings?.totalShares);
    totalSharesInput.value = Number.isFinite(currentTotalShares) && currentTotalShares > 0 ? String(currentTotalShares) : (Number.isFinite(totalShares) ? totalShares.toFixed(4) : '');
    totalSharesInput.onchange = async () => {
      const nextValue = Number(totalSharesInput.value);
      const next = {
        ...getDefaultFundSettings(),
        ...(currentScenario.fundSettings || {}),
        totalShares: Number.isFinite(nextValue) ? nextValue : null
      };
      await ScenarioManager.update(currentScenario.id, { fundSettings: next });
      currentScenario = await getScenario(currentScenario.id);
      await loadFundsSummaryCards(container, options);
    };
  }

  const detailWrap = document.createElement('div');
  detailWrap.className = 'summary-cards-group';
  const detailTitle = document.createElement('div');
  detailTitle.className = 'summary-cards-group-title';
  // Always render the equity detail grid (filtered equities)
  detailTitle.textContent = 'Equity Accounts';
  detailWrap.appendChild(detailTitle);

  const detailGrid = document.createElement('div');
  detailGrid.className = 'grid-container';
  detailWrap.appendChild(detailGrid);
  container.appendChild(detailWrap);

  // Render equity detail grid only
  {
    const flows = computeInvestorFlows({ scenario: currentScenario, accounts, asOfDate });
    const rows = equityAccounts.map(a => {
      const shares = Number(sharesById[a.id] || 0);
      const ownership = totalShares > 0 ? (shares / totalShares) : 0;
      const impliedValue = sharePrice === null ? 0 : shares * sharePrice;
      const f = flows[a.id] || { contributions: 0, redemptions: 0 };
      return {
        accountId: a.id,
        name: a.name || 'Unnamed',
        shares,
        ownershipPct: ownership * 100,
        impliedValue,
        contributions: f.contributions,
        redemptions: f.redemptions
      };
    });

    const columnsKey = 'funds-equity';
    const shouldRebuild = !fundSummaryTable || fundSummaryTable?.element !== detailGrid || fundSummaryTable?.__ftrackColumnsKey !== columnsKey;
    if (shouldRebuild) {
      try {
        fundSummaryTable?.destroy?.();
      } catch (_) {
        // ignore
      }

      fundSummaryTable = await createGrid(detailGrid, {
        data: rows,
        headerWordWrap: false,
        columns: [
        { title: 'Investor', field: 'name', headerSort: false },
        {
          title: 'Shares',
          field: 'shares',
          headerSort: false,
          hozAlign: 'right',
          topCalc: 'sum',
          formatter: (cell) => formatNumberDisplay(cell.getValue() || 0, 4),
          topCalcFormatter: (cell) => formatNumberDisplay(cell.getValue() || 0, 4)
        },
        {
          title: 'Ownership %',
          field: 'ownershipPct',
          headerSort: false,
          hozAlign: 'right',
          formatter: (cell) => (Number(cell.getValue() || 0)).toFixed(2) + '%'
        },
        {
          title: 'Implied Value',
          field: 'impliedValue',
          headerSort: false,
          topCalc: 'sum',
          formatter: (cell) => formatMoneyDisplay(cell.getValue() || 0),
          topCalcFormatter: (cell) => formatMoneyDisplay(cell.getValue() || 0)
        },
        {
          title: 'Net Contributions',
          field: 'contributions',
          headerSort: false,
          topCalc: 'sum',
          formatter: (cell) => formatMoneyDisplay(cell.getValue() || 0),
          topCalcFormatter: (cell) => formatMoneyDisplay(cell.getValue() || 0)
        },
        {
          title: 'Net Redemptions',
          field: 'redemptions',
          headerSort: false,
          topCalc: 'sum',
          formatter: (cell) => formatMoneyDisplay(cell.getValue() || 0),
          topCalcFormatter: (cell) => formatMoneyDisplay(cell.getValue() || 0)
        }
        ]
      });

      fundSummaryTable.__ftrackColumnsKey = columnsKey;
    } else {
      await refreshGridData(fundSummaryTable, rows);
    }
  }
  // end forced equity block

  restorePageScroll(scrollSnapshot);
  } catch (err) {
    console.error('[FundsSummary] failed to render', err);
    try {
      container.innerHTML = '';
      const errEl = document.createElement('div');
      errEl.className = 'empty-message';
      errEl.textContent = 'Failed to load funds summary: ' + (err?.message || String(err));
      container.appendChild(errEl);
    } catch (e) {
      // swallow
    }
  }
}

async function loadGeneralSummaryCards(container, options = {}) {

  if (!container) {
    return;
  }

  if (!currentScenario) {
    container.innerHTML = '';
    return;
  }

  const accounts = currentScenario.accounts || [];
  const scopeOptions = ['All', 'Asset', 'Liability', 'Equity', 'Income', 'Expense'];
  const projectionsIndex = buildProjectionsIndex(getScenarioProjectionRows(currentScenario));
  const scrollSnapshot = getPageScrollSnapshot();
  // no debug messages; show empty state if no accounts
  if (!accounts || !Array.isArray(accounts) || !accounts.length) {
    container.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'empty-message';
    empty.textContent = 'No accounts found in current scenario.';
    container.appendChild(empty);
    return;
  }

  const lookupData = await loadLookup('lookup-data.json');
  const accountTypeNameById = new Map((lookupData?.accountTypes || []).map((t) => [Number(t.id), t.name]));
  const getAccountTypeId = (account) => {
    const raw = account?.type;
    if (raw && typeof raw === 'object') {
      const id = Number(raw?.id);
      return Number.isFinite(id) ? id : 0;
    }
    const id = Number(raw);
    return Number.isFinite(id) ? id : 0;
  };
  const getAccountTypeName = (account) => accountTypeNameById.get(getAccountTypeId(account)) || '';
  // The account menu owns its type/group list filter so the interaction is
  // consistent with every other account picker in the application.
  container.innerHTML = '';

  let toolbar = container.querySelector(':scope > .summary-cards-toolbar');
  if (!options.simple) {
    // Create filter controls
    const accountSelect = document.createElement('select');
    accountSelect.id = 'general-summary-account';
    accountSelect.className = 'input-select control-select';

    accountSelect.addEventListener('change', async () => {
      generalSummaryAccountId = Number(accountSelect.value) || 0;
      await loadGeneralSummaryCards(container, options);
    });

    // Create filter button and modal
    const filterButton = document.createElement('button');
    filterButton.type = 'button';
    filterButton.className = 'icon-btn';
    filterButton.title = 'Open filters';
    filterButton.textContent = '⚙';
    filterButton.setAttribute('aria-label', 'Filters');

    const filterModal = createFilterModal({
      id: 'general-summary-filter-modal',
      title: 'Filter Summary',
      trigger: filterButton,
      items: [
        { id: 'account', label: 'Account:', control: accountSelect }
      ]
    });

    // Create toolbar container
    toolbar = document.createElement('div');
    toolbar.className = 'grid-toolbar summary-cards-toolbar';
    toolbar.appendChild(filterButton);
    container.appendChild(toolbar);

    // Populate filter values
    const selectedId = Number(generalSummaryAccountId) || 0;
    populateAccountSelect(accountSelect, {
      accounts,
      accountGroups: currentScenario.accountGroups || [],
      scope: generalSummaryScope,
      selectedValue: selectedId ? String(selectedId) : '0',
      includeAll: false,
      emptyLabel: 'All Accounts',
      emptyValue: '0',
      preserveCurrentOutsideScope: false,
      onScopeChange: (nextScope) => {
        generalSummaryScope = nextScope;
      }
    });
    generalSummaryAccountId = Number(accountSelect.value) || 0;
  }


  // Clear any previous empty messages.
  container.querySelectorAll(':scope > .empty-message').forEach((el) => el.remove());

  let filteredAccounts = filterAccountsByScope(
    accounts,
    currentScenario.accountGroups || [],
    generalSummaryScope
  );

  if (Number(generalSummaryAccountId) > 0) {
    filteredAccounts = filteredAccounts.filter((a) => Number(a.id) === Number(generalSummaryAccountId));
  }
  filteredAccounts = filteredAccounts.filter(account => accountBehaviorAt(account,
    currentScenario.timeframe?.endDate || formatDateOnly(new Date())) !== 'virtual');

  if (!filteredAccounts.length) {
    let emptyMessage = container.querySelector(':scope > .empty-message');
    if (!emptyMessage) {
      emptyMessage = document.createElement('div');
      emptyMessage.className = 'empty-message';
      container.appendChild(emptyMessage);
    }
    emptyMessage.textContent = 'No accounts match this filter.';
    // Still render an empty summary-cards-groups container for layout consistency
    let groupWrapper = container.querySelector(':scope > .summary-cards-groups');
    if (!groupWrapper) {
      groupWrapper = document.createElement('div');
      groupWrapper.className = 'summary-cards-groups';
      container.appendChild(groupWrapper);
    }

    groupWrapper.innerHTML = '';
    restorePageScroll(scrollSnapshot);
    return;
  }

  // Build Debt-style grouped account cards (excluding Zero Date).
  let groupWrapper = container.querySelector(':scope > .summary-cards-groups');
  if (!groupWrapper) {
    groupWrapper = document.createElement('div');
    groupWrapper.className = 'summary-cards-groups';

    // Insert after toolbar, before the detail grid.
    if (toolbar && toolbar.parentNode === container) {
      if (toolbar.nextSibling) container.insertBefore(groupWrapper, toolbar.nextSibling);
      else container.appendChild(groupWrapper);
    } else {
      container.appendChild(groupWrapper);
    }
  }

  groupWrapper.innerHTML = '';

  const groupedAccounts = filteredAccounts.reduce((groups, account) => {
    const typeName = getAccountTypeName(account) || 'Unknown';
    if (!groups[typeName]) {
      groups[typeName] = [];
    }
    groups[typeName].push(account);
    return groups;
  }, {});

  const orderedGroupKeys = (() => {
    const preferredOrder = ['Liability', 'Asset', 'Equity', 'Income', 'Expense'];
    const remaining = Object.keys(groupedAccounts).filter(key => !preferredOrder.includes(key)).sort();
    if (generalSummaryScope) {
      return Object.keys(groupedAccounts);
    }
    return [...preferredOrder.filter(key => groupedAccounts[key]), ...remaining];
  })();

  let totalStarting = 0;
  let totalProjectedEnd = 0;
  let totalInterestEarned = 0;
  let totalInterestPaid = 0;

  const getAccountProjections = (accountId) => projectionsIndex?.byAccountId?.get?.(accountId) || [];

  for (const groupKey of orderedGroupKeys) {
    const groupContainer = document.createElement('div');
    groupContainer.className = 'summary-cards-group';

    const groupTitle = document.createElement('div');
    groupTitle.className = 'summary-cards-group-title';
    groupTitle.textContent = groupKey;
    groupContainer.appendChild(groupTitle);

    const grid = document.createElement('div');
    grid.className = 'summary-cards-grid';

    for (const account of groupedAccounts[groupKey] || []) {
      const startingBalance = account?.startingBalance ?? account?.balance ?? 0;
      totalStarting += Number(startingBalance || 0);

      const accountProjections = getAccountProjections(account?.id);
      const projectedEnd = accountProjections.length
        ? (accountProjections[accountProjections.length - 1]?.balance ?? startingBalance)
        : startingBalance;
      totalProjectedEnd += Number(projectedEnd || 0);

      let interestEarned = 0;
      let interestPaid = 0;
      for (const p of accountProjections) {
        const buckets = getProjectionInterestBuckets(p);
        interestEarned += buckets.earned;
        interestPaid += buckets.paidNegative;
      }
      totalInterestEarned += interestEarned;
      totalInterestPaid += interestPaid;

      const card = document.createElement('div');
      card.className = 'summary-card';
      card.innerHTML = `
        <div class="summary-card-title">${account?.name || 'Unnamed'}</div>
        <div class="summary-card-row"><span class="label">Starting Balance:</span><span class="value">${formatMoneyDisplay(startingBalance)}</span></div>
        <div class="summary-card-row"><span class="label">Projected End:</span><span class="value">${formatMoneyDisplay(projectedEnd)}</span></div>
        <div class="summary-card-row"><span class="label">Interest Earned:</span><span class="value interest-earned">${formatMoneyDisplay(interestEarned)}</span></div>
        <div class="summary-card-row"><span class="label">Interest Paid:</span><span class="value interest-paid">${formatMoneyDisplay(interestPaid)}</span></div>
      `;
      grid.appendChild(card);
    }

    groupContainer.appendChild(grid);
    groupWrapper.appendChild(groupContainer);
  }

  const { nav, totalAssets, totalLiabilities } = computeNav({ accounts: filteredAccounts, projectionsIndex, asOfDate: null });
  const interestDirection = Number(totalInterestEarned || 0) + Number(totalInterestPaid || 0);
  const totalCard = document.createElement('div');
  totalCard.className = 'summary-card overall-total';
  {
    const rows = [
      renderSummaryMetric({
        label: 'Starting Balance:',
        valueHtml: formatMoneyDisplay(totalStarting),
        calc: 'Sum of starting balances for the accounts included by the current filters.',
        use: 'Baseline for comparing projected outcomes.',
        shows: 'Combined starting position for the selected scope.'
      }),
      renderSummaryMetric({
        label: 'Projected End:',
        valueHtml: formatMoneyDisplay(totalProjectedEnd),
        calc: 'Sum of each account’s last projected balance (falls back to starting balance if no projections).',
        use: 'End-of-horizon snapshot for the selected scope.',
        shows: 'Combined projected end balance across selected accounts.'
      }),
      renderSummaryMetric({
        label: 'Interest Earned:',
        valueHtml: formatMoneyDisplay(totalInterestEarned),
        valueClass: 'interest-earned',
        calc: 'Sum of positive `interest` values across projections for the selected accounts.',
        use: 'Understand interest income contribution.',
        shows: 'Total interest earned over the projection horizon.'
      }),
      renderSummaryMetric({
        label: 'Interest Paid:',
        valueHtml: formatMoneyDisplay(totalInterestPaid),
        valueClass: 'interest-paid',
        calc: 'Sum of negative `interest` values across projections for the selected accounts.',
        use: 'Understand interest cost contribution.',
        shows: 'Total interest paid over the projection horizon.'
      }),
      renderSummaryMetric({
        label: 'Interest Direction:',
        valueHtml: formatMoneyDisplay(interestDirection),
        valueClass: interestDirection >= 0 ? 'interest-earned' : 'interest-paid',
        calc: 'Interest Earned + Interest Paid (net interest).',
        use: 'Single signal for whether interest is net positive or net negative.',
        shows: 'Net interest over the projection horizon.'
      }),
      renderSummaryMetric({
        label: 'Net Worth:',
        valueHtml: formatMoneyDisplay(nav),
        calc: 'Total Assets − Total Liabilities for the selected scope.',
        use: 'Quick solvency snapshot.',
        shows: 'Combined net worth for the selected accounts.'
      }),
      renderSummaryMetric({
        label: 'Total Assets:',
        valueHtml: formatMoneyDisplay(totalAssets),
        valueClass: 'positive',
        calc: 'Sum of balances for asset accounts within the selected scope.',
        use: 'Understand asset base size.',
        shows: 'Combined assets for the selected accounts.'
      }),
      renderSummaryMetric({
        label: 'Total Liabilities:',
        valueHtml: formatMoneyDisplay(-Math.abs(totalLiabilities || 0)),
        valueClass: 'negative',
        calc: 'Sum of balances for liability accounts within the selected scope.',
        use: 'Understand debt load.',
        shows: 'Combined liabilities for the selected accounts.'
      }),
      renderSummaryMetric({
        label: 'Accounts:',
        valueHtml: String(filteredAccounts.length),
        calc: 'Count of accounts included after filters are applied.',
        use: 'Validate scope of this summary.',
        shows: 'Number of accounts included in totals.'
      })
    ];
    totalCard.innerHTML = `<div class="summary-card-title">OVERALL TOTAL</div>${rows.join('')}`;
  }
    // Place overall total at the top of the summary container so it uses full width
    try {
      if (groupWrapper && groupWrapper.parentNode === container) {
        container.insertBefore(totalCard, groupWrapper);
      } else {
        container.appendChild(totalCard);
      }
    } catch (e) {
      groupWrapper.appendChild(totalCard);
    }

  // Repayment goals from Advanced Goal Solver (pay_down_by_date goals).
  const solverGoals = (currentScenario?.advancedGoalSettings?.goals || []).filter(
    (g) => g?.type === 'pay_down_by_date'
  );
  if (solverGoals.length > 0) {
    let repaymentSection = container.querySelector(':scope > .repayment-goals-section');
    if (!repaymentSection) {
      repaymentSection = document.createElement('div');
      repaymentSection.className = 'repayment-goals-section';
      container.appendChild(repaymentSection);
    }
    repaymentSection.innerHTML = '';

    const sectionTitle = document.createElement('div');
    sectionTitle.className = 'summary-cards-group-title';
    sectionTitle.textContent = 'Repayment Goals';
    repaymentSection.appendChild(sectionTitle);

    const grid = document.createElement('div');
    grid.className = 'summary-cards-grid';

    for (const goal of solverGoals) {
      const goalAccount = (currentScenario?.accounts || []).find(
        (a) => Number(a.id) === Number(goal.accountId)
      );
      if (!goalAccount) continue;

      const targetAmount = goal.targetAmount ?? 0;
      const goalEndDate = goal.endDate ? parseDateOnly(goal.endDate) : null;
      const projectedAtDue = getBalanceAsOf({ account: goalAccount, projectionsIndex, asOfDate: goalEndDate });
      const onTrack = projectedAtDue >= targetAmount - 0.01;

      const card = document.createElement('div');
      card.className = 'summary-card';
      card.innerHTML = `
        <div class="summary-card-title">${goalAccount.name || 'Unnamed'}</div>
        <div class="summary-card-row"><span class="label">Type:</span><span class="value">Repayment Goal</span></div>
        <div class="summary-card-row"><span class="label">Target Balance:</span><span class="value">${formatMoneyDisplay(targetAmount)}</span></div>
        <div class="summary-card-row"><span class="label">Due Date:</span><span class="value">${goal.endDate || 'N/A'}</span></div>
        <div class="summary-card-row"><span class="label">Projected at Due:</span><span class="value">${formatMoneyDisplay(projectedAtDue)}</span></div>
        <div class="summary-card-row"><span class="label">Status:</span><span class="value ${onTrack ? 'positive' : 'negative'}">${onTrack ? 'On Track' : 'Off Track'}</span></div>
      `;
      grid.appendChild(card);
    }

    repaymentSection.appendChild(grid);
  }

  // Funds-style detail grid (stable DOM node so Tabulator instance can be reused).
  // Disable detail grid rendering for General workflow summary section.
  // Only show the summary card grid (matches expected UI).
}

async function loadSummaryCards(container, options = {}) {
  // Always declare workflowConfig before any usage
  const workflowConfig = getWorkflowConfig();
  if (!workflowConfig?.showSummaryCards) {
    if (container) container.innerHTML = '';
    return;
  }

  // Always default to summary card grid view on load
  if (typeof window !== 'undefined') {
    if (typeof generalSummaryScope !== 'string') generalSummaryScope = '';
    if (typeof generalSummaryAccountId !== 'number') generalSummaryAccountId = 0;
  }

  if (isDebtWorkflow(workflowConfig)) {
    // debt workflow branch
    await loadDebtSummaryCards(container, options);
    return;
  }

  if (isGeneralWorkflow(workflowConfig)) {
    // general workflow branch
    await loadGeneralSummaryCards(container, options);
    return;
  }

  if (isFundsWorkflow(workflowConfig)) {
    // funds workflow branch
    await loadFundsSummaryCards(container, options);
    return;
  }

  // no workflow branch matched (silently ignore)
}

async function refreshSummaryCards() {
  const workflowConfig = getWorkflowConfig();
  if (!workflowConfig?.showSummaryCards) {
    return;
  }

  const useSimple = isGeneralWorkflow(workflowConfig);
  await loadSummaryCards(getEl('summaryCardsContent'), { simple: useSimple });
}

// Load projections section (buttons and grid)
async function loadProjectionsSection(container) {
  const isRenderCurrent = capturePlanningRenderAuthority();
  return loadProjectionsSectionCore({
    container,
    scenarioState: {
      get: () => currentScenario,
      set: setCurrentScenarioIfActive
    },
    getWorkflowConfig,
    state: {
      getProjectionAccountFilterId: () => projectionsAccountFilterId,
      setProjectionAccountFilterId: (nextId) => {
        projectionsAccountFilterId = nextId;
      },
      getProjectionPeriod: () => projectionPeriod,
      setProjectionPeriod: (nextPeriod) => {
        projectionPeriod = nextPeriod;
      },
      getProjectionPeriodType: () => projectionPeriodType,
      setProjectionPeriodType: (nextType) => {
        projectionPeriodType = nextType;
        const nextId = mapPeriodTypeNameToId(nextType) || 3;
        patchUiState({
          viewPeriodTypeIds: {
            ...(uiState?.viewPeriodTypeIds || {}),
            projections: nextId
          }
        });
      },
      getProjectionPeriods: () => projectionPeriods,
      setProjectionPeriods: (nextPeriods) => {
        projectionPeriods = nextPeriods;
      },
      getGroupBy: () => projectionsGroupBy,
      setGroupBy: (nextField) => {
        projectionsGroupBy = nextField;
      }
    },
    tables: {
      getMasterTransactionsTable: () => masterTransactionsTable,
      getMasterBudgetTable: () => masterBudgetTable
    },
    callbacks: {
      loadBudgetGrid: (...args) => (
        isRenderCurrent() ? loadBudgetGrid(...args) : Promise.resolve()
      ),
      loadSummaryCards: (...args) => (
        isRenderCurrent() ? loadSummaryCards(...args) : Promise.resolve()
      ),
      updateTransactionTotals,
      updateBudgetTotals,
      updateProjectionTotals,
      runProjectionNavigation: (
        action,
        {
          reason = 'projection action',
          periodWindowChanged = false
        } = {}
      ) => (
        runPlanningNavigation(async (isCurrentNavigation) => {
          const completed = await action(isCurrentNavigation);
          if (!completed || !isCurrentNavigation()) return;

          const workflowConfig = getWorkflowConfig();
          if (periodWindowChanged) {
            projectionPeriods = [];
            projectionPeriod = null;
            budgetPeriods = [];
            budgetPeriod = null;

            if (workflowShowsPlanActuals(workflowConfig)) {
              const budgetContainer = getEl('budgetTable');
              if (budgetContainer) {
                await loadBudgetGrid(budgetContainer);
                if (!isCurrentNavigation()) return;
              }
            }

            if (workflowConfig?.showProjections) {
              const projectionsContainer = getEl('projectionsContent');
              if (projectionsContainer) {
                await loadProjectionsSection(projectionsContainer);
                if (!isCurrentNavigation()) return;
              }
            }
          }

          if (workflowConfig?.showSummaryCards) {
            await refreshSummaryCards();
          }
        }, {
          lane: 'projection',
          reason
        })
      ),
      getFilteredProjections,
      isRenderCurrent,
      getEl
    },
    logger
  });
}

function renderNoScenarioPlaceholder(container) {
  if (!container) return;
  const placeholder = document.createElement('div');
  placeholder.className = 'empty-message';
  placeholder.dataset.emptyReason = 'no-scenario';
  placeholder.textContent = 'No scenario selected. Create a scenario to begin.';
  container.replaceChildren(placeholder);
}

function clearScenarioDataSurfaces(containers) {
  teardownPlanActualsGridCore({
    container: containers.budgetTable,
    teardownRecurringView: teardownRecurringRulesDetailGrid
  });

  for (const table of [
    masterTransactionsTable,
    masterBudgetTable,
    fundSummaryTable,
    generalSummaryTable
  ]) {
    try {
      table?.destroy?.();
    } catch (_) {
      // A detached table must not prevent the remaining surfaces from clearing.
    }
  }
  masterTransactionsTable = null;
  masterBudgetTable = null;
  fundSummaryTable = null;
  generalSummaryTable = null;

  [
    'accountsSection',
    'transactionsSection',
    'budgetSection',
    'projectionsSection'
  ].forEach((sectionId) => {
    const controls = getEl(sectionId)?.querySelector('.card-header-controls');
    controls?.replaceChildren();
  });
  document.querySelectorAll('.filter-modal-overlay').forEach((overlay) => overlay.remove());

  [
    containers.accountsTable,
    containers.transactionsTable,
    containers.budgetTable,
    containers.projectionsContent,
    containers.summaryCardsContent,
    getEl('generatePlanContent')
  ].forEach(renderNoScenarioPlaceholder);
  renderActiveBudgetReviewReminders();
}

// Load all data for current scenario
async function loadScenarioData() {
  const containers = {
    accountsTable: getEl('accountsTable'),
    transactionsTable: getEl('transactionsTable'),
    dashboardReviewReminders: getEl('dashboardReviewReminders'),
    budgetTable: getEl('budgetTable'),
    projectionsContent: getEl('projectionsContent'),
    summaryCardsContent: getEl('summaryCardsContent')
  };

  const workflowConfig = getWorkflowConfig();

  if (currentScenario && isFundsWorkflow(workflowConfig)) {
    await ensureFundSettingsInitialized();
  }
  
  // Show/hide sections based on workflow
  const accountsSection = getEl('accountsSection');
  const generatePlanSection = getEl('generatePlanSection');
  const txSection = getEl('transactionsSection');
  const budgetSection = getEl('budgetSection');
  const projectionsSection = getEl('projectionsSection');
  const summaryCardsSection = getEl('summaryCardsSection');

  const showAccounts = workflowConfig ? !!workflowConfig.showAccounts : true;
  const showGeneratePlan = workflowConfig ? !!workflowConfig.showGeneratePlan : false;
  const activity = getActivityConfig(workflowConfig);
  const showTransactions = activity?.surface === 'transactions';
  const showProjections = workflowConfig ? !!workflowConfig.showProjections : true;
  const showBudget = activity?.surface === 'planActuals';
  const showSummaryCards = workflowConfig ? !!workflowConfig.showSummaryCards : false;
  
  if (showAccounts) accountsSection.classList.remove('hidden'); else accountsSection.classList.add('hidden');
  generatePlanSection.classList.toggle('hidden', !showGeneratePlan);
  if (showTransactions) txSection.classList.remove('hidden'); else txSection.classList.add('hidden');
  if (showProjections) projectionsSection.classList.remove('hidden'); else projectionsSection.classList.add('hidden');
  if (showBudget) budgetSection.classList.remove('hidden'); else budgetSection.classList.add('hidden');
  if (showSummaryCards) summaryCardsSection.classList.remove('hidden'); else summaryCardsSection.classList.add('hidden');

  const rowMiddle = getEl('row-middle');
  const middleTitle = rowMiddle?.querySelector(':scope > .dash-row-header .dash-row-title');
  if (middleTitle) {
    middleTitle.textContent = showAccounts && showTransactions
      ? 'Accounts & Planning'
      : (showAccounts ? 'Accounts' : 'Planning');
  }

  // For detail workflows: hide the outer accordion wrapper and expand the
  // body so the Tabulator grid fills all available space.
  if (rowMiddle) {
    const isMiddleDetail = workflowConfig?.accountsMode === 'detail' || workflowConfig?.transactionsMode === 'detail';
    if (isMiddleDetail) {
      rowMiddle.classList.add('mode-detail');
      rowMiddle.classList.remove('hidden');
    } else {
      rowMiddle.classList.remove('mode-detail');
      if (showAccounts || showTransactions) {
        rowMiddle.classList.remove('hidden');
      } else {
        rowMiddle.classList.add('collapsed');
        rowMiddle.classList.add('hidden');
      }
    }
  }

  if (budgetSection) {
    if (showBudget && activity?.presentation === 'detail') {
      budgetSection.classList.add('mode-detail');
    } else {
      budgetSection.classList.remove('mode-detail');
    }
  }

  if (projectionsSection) {
    if (workflowConfig?.projectionsMode === 'detail') {
      projectionsSection.classList.add('mode-detail');
    } else {
      projectionsSection.classList.remove('mode-detail');
    }
  }

  if (!currentScenario) {
    clearScenarioDataSurfaces(containers);
    return;
  }

  renderActiveBudgetReviewReminders();

  // Clear any stale placeholders without destroying stable grid containers.
  containers.accountsTable.querySelectorAll(':scope > .empty-message').forEach((el) => el.remove());
  containers.transactionsTable.querySelectorAll(':scope > .empty-message').forEach((el) => el.remove());
  containers.budgetTable.querySelectorAll(':scope > .empty-message').forEach((el) => el.remove());
  // Load or clear each section based on workflow visibility
  if (showAccounts) {
    await loadAccountsGrid(containers.accountsTable);
  } else {
    disposeVirtualEditors(containers.accountsTable);
    containers.accountsTable.innerHTML = '';
  }

  // Load Generate Plan section if applicable
  if (showGeneratePlan) {
    await loadGeneratePlanSection(getEl('generatePlanContent'));
  } else {
    const genEl = getEl('generatePlanContent'); if (genEl) genEl.innerHTML = '';
  }

  // Load transactions grid if visible
  if (showTransactions) {
    await loadMasterTransactionsGrid(containers.transactionsTable);
  } else {
    containers.transactionsTable.innerHTML = '';
  }

  if (showBudget) {
    await loadBudgetGrid(containers.budgetTable);
  } else {
    teardownPlanActualsGridCore({
      container: containers.budgetTable,
      teardownRecurringView: teardownRecurringRulesDetailGrid
    });
  }

  if (showProjections) {
    await loadProjectionsSection(containers.projectionsContent);
  } else {
    containers.projectionsContent.innerHTML = '';
  }
  
  // Load summary cards AFTER projections so they have data to work with
  if (showSummaryCards) {
    // Only use simplified summary mode for the General workflow; Funds and Debt get the full UI
    const workflowConfig = getWorkflowConfig();
    const useSimple = isGeneralWorkflow(workflowConfig);
    await loadSummaryCards(containers.summaryCardsContent, { simple: useSimple });
  } else {
    // Clear previous summary content when this workflow hides summaries
    if (containers.summaryCardsContent) containers.summaryCardsContent.innerHTML = '';
  }
}

function renderWorkflowNav(container) {
  if (!container) return;

  container.innerHTML = '';
  const activeId = getWorkflowById(currentWorkflowId)?.id || DEFAULT_WORKFLOW_ID;

  (WORKFLOWS || []).forEach((workflow) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `workflow-nav-item${workflow.id === activeId ? ' active' : ''}`;
    btn.textContent = workflow.name || workflow.id;
    btn.addEventListener('click', async () => {
      const nextId = getWorkflowById(workflow.id)?.id || DEFAULT_WORKFLOW_ID;
      const closeMobileSidebar = () => {
        if (window.matchMedia?.('(max-width: 640px)').matches) {
          container.closest('.sidebar')?.classList.remove('open');
          document.querySelector('.sidebar-backdrop')?.classList.add('hidden');
        }
      };

      try {
        await runPlanningNavigation(async (isCurrentNavigation) => {
          currentWorkflowId = nextId;
          await patchUiState({ lastWorkflowId: nextId });
          if (!isCurrentNavigation()) return;

          renderWorkflowNav(container);
          await loadScenarioData();
        }, {
          lane: 'workflow',
          reason: `workflow ${nextId}`
        });
      } catch (err) {
        logger.error('[WorkflowNav] Failed to reload scenario data after workflow switch:', err);
      } finally {
        closeMobileSidebar();
      }
    });

    container.appendChild(btn);
  });
}

// --- Place all function declarations above init() for hoisting and clarity ---

function renderLegacyUpgradeBlockedState() {
  const forecast = document.getElementById('panel-forecast');
  if (!forecast) return;
  forecast.innerHTML = `
    <main class="data-upgrade-blocked">
      <h1>Browser data was left unchanged</h1>
      <p>
        FTrack has not opened the legacy cache because it must be upgraded and
        validated before the application can safely use it.
      </p>
      <button type="button" class="icon-btn icon-btn--primary">Review Browser Data</button>
    </main>
  `;
  forecast.querySelector('button')?.addEventListener('click', () => window.location.reload());
}

// Initialize the page
async function init() {
  loadGlobals();
  initTooltips();
  const browserDataReady = await ensureLegacyBrowserDataReviewed();
  if (!browserDataReady) {
    renderLegacyUpgradeBlockedState();
    return;
  }
  await loadUiState();
  const containers = buildGridContainer({
    accordionStates: uiState?.accordionStates || {},
    onAccordionToggle: (id, isOpen) => {
      const current = uiState?.accordionStates || {};
      patchUiState({ accordionStates: { ...current, [id]: isOpen } });
    }
  });
  document.addEventListener('ftrack:cloudDataApplied', () => window.location.reload(), { once: true });
  document.addEventListener('ftrack:scenariosRestored', () => {
    void buildScenarioGrid(containers.scenarioSelector);
  });
  document.addEventListener('ftrack:agentDataApplied', () => {
    void (async () => {
      await buildScenarioGrid(containers.scenarioSelector);
    })().catch(error => logger.error('[Agent] UI refresh failed:', error));
  });
  await initializeCloudSync();
  document.addEventListener('forecast:statements', () => {
    if (!currentScenario) { notifyError('Select a scenario first.'); return; }
    void openStatementReconciliationModal({ scenarioId: currentScenario.id, onApplied: async () => {
      currentScenario = await getScenario(currentScenario.id);
      await loadScenarioData();
    } });
  });
  renderWorkflowNav(containers.workflowNav);
  document.addEventListener('forecast:accountsUpdated', () => {
    const workflowConfig = getWorkflowConfig();
    void requestPlanningRefresh({
      scenarioId: currentScenario?.id,
      refreshActivity: true,
      includeGeneratePlan: Boolean(workflowConfig?.showGeneratePlan),
      includeProjections: Boolean(workflowConfig?.showProjections),
      includeSummary: Boolean(workflowConfig?.showSummaryCards),
      reason: 'an account change'
    });
  });

  let refreshInFlight = false;
  document.addEventListener('forecast:refresh', async (event) => {
    if (refreshInFlight) return;
    if (!currentScenario) return;
    const refreshButton = event?.detail?.button;
    refreshInFlight = true;
    if (refreshButton) {
      refreshButton.disabled = true;
      refreshButton.classList.add('is-loading');
      refreshButton.setAttribute('aria-busy', 'true');
    }
    try {
      await runPlanningNavigation(async (isCurrentNavigation) => {
        const scenarioId = Number(currentScenario?.id || 0);
        if (!scenarioId || !isCurrentNavigation()) return;

        const refreshedScenario = await getScenario(scenarioId);
        if (!refreshedScenario || !isCurrentNavigation()) return;

        currentScenario = refreshedScenario;
        // Clear cached period arrays so all grids recompute from the freshly-loaded
        // scenario's date window (budget window / projection config may have changed).
        transactionsPeriods = [];
        budgetPeriods = [];
        projectionPeriods = [];
        await loadScenarioData();
      }, {
        lane: 'refresh',
        reason: 'manual refresh'
      });
    } catch (err) {
      logger.error('[Forecast] Refresh failed:', err);
    } finally {
      if (refreshButton?.isConnected) {
        refreshButton.disabled = false;
        refreshButton.classList.remove('is-loading');
        refreshButton.removeAttribute('aria-busy');
      }
      refreshInFlight = false;
    }
  });

  const projectionRefreshTimers = new Map();
  document.addEventListener('forecast:planChanged', (event) => {
    const scenarioId = Number(event?.detail?.scenarioId || currentScenario?.id || 0);
    if (!scenarioId || Number(currentScenario?.id || 0) !== scenarioId) return;
    const currentConfig = getScenarioTimeframe(currentScenario);
    if (currentConfig.startDate && currentConfig.endDate) {
      document.documentElement.dataset.projectionRefreshingScenarioId = String(scenarioId);
    }

    const workflowConfig = getWorkflowConfig();
    void requestPlanningRefresh({
      scenarioId,
      refreshActivity: workflowShowsPlanActuals(workflowConfig),
      includeGeneratePlan: Boolean(workflowConfig?.showGeneratePlan),
      includeProjections: Boolean(workflowConfig?.showProjections),
      includeSummary: Boolean(workflowConfig?.showSummaryCards),
      reason: event?.detail?.reason || 'a plan change'
    });

    const existingTimer = projectionRefreshTimers.get(scenarioId);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(async () => {
      projectionRefreshTimers.delete(scenarioId);
      if (Number(currentScenario?.id || 0) !== scenarioId) return;

      try {
        const latest = await getScenario(scenarioId);
        const timeframe = getScenarioTimeframe(latest);
        const config = latest?.projection?.config || {};
        if (!timeframe.startDate || !timeframe.endDate) return;

        await generateProjections(scenarioId, {
          startDate: timeframe.startDate,
          endDate: timeframe.endDate,
          periodTypeId: timeframe.periodTypeId,
          asOfDate: config.asOfDate ?? null,
          openCommitmentStartDate: config.openCommitmentStartDate ?? null
        });

        const workflowConfig = getWorkflowConfig();
        await requestPlanningRefresh({
          scenarioId,
          refreshActivity: false,
          includeProjections: Boolean(workflowConfig?.showProjections),
          includeSummary: Boolean(workflowConfig?.showSummaryCards),
          reason: 'automatic projection generation'
        });
      } catch (err) {
        logger.error('[Projections] Automatic refresh failed:', err);
      } finally {
        if (
          document.documentElement.dataset.projectionRefreshingScenarioId ===
          String(scenarioId)
        ) {
          delete document.documentElement.dataset.projectionRefreshingScenarioId;
        }
      }
    }, 500);
    projectionRefreshTimers.set(scenarioId, timer);
  });

  await buildScenarioGrid(containers.scenarioSelector);
  // loadScenarioData is called from buildScenarioGrid when the initial scenario is set.
  
}

init().catch(err => {
  console.error('forecast-controller: init failed', err);
  notifyError('Initialization failed: ' + (err?.message || 'Unknown error'));
});
