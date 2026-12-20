import * as DataStore from './storage-service.js';
import { downloadJsonData } from './export-service.js';
import { mergeWorkspaces, sameSyncedContent, stampWorkspaceChanges } from '../../shared/workspace-merge.js';
import { validateAppData } from './validation-service.js';
import {
  classifyCloudReconciliation,
  decodeCloudSnapshot,
  encodeCloudSnapshot,
  mergeMissingCloudScenarios,
  scenariosMissingFrom
} from './cloud-snapshot-codec.js?v=workshop-recovery-1';
import {
  createFirebaseAccount,
  getWorkspaceManifest,
  initializeFirebaseCloud,
  isFirebaseConfigured,
  listWorkspaceRevisions,
  loadWorkspaceRevision,
  observeFirebaseAuth,
  observeWorkspaceManifest,
  publishWorkspaceRevision,
  sendFirebasePasswordReset,
  signInFirebase,
  signOutFirebase
} from '../../vendor/firebase-client.bundle.js?v=workshop-recovery-1';

const META_KEY = 'ftrack:cloud-sync-meta:v1';
const WORKSPACE_ID = 'default';
const listeners = new Set();

let state = {
  phase: isFirebaseConfigured() ? 'signed-out' : 'unconfigured',
  label: isFirebaseConfigured() ? 'Sign in' : 'Local only',
  configured: isFirebaseConfigured(),
  user: null,
  pending: false,
  lastSyncedAt: null,
  error: null,
  conflict: null
};
let initialized = false;
let authUnsubscribe = null;
let manifestUnsubscribe = null;
let syncTimer = null;
let syncPromise = null;
let activeUid = null;
let suppressRemoteRevision = null;
let cloudQueue = Promise.resolve();
function serializedCloud(task) {
  const result = cloudQueue.catch(() => undefined).then(task);
  cloudQueue = result.catch(() => undefined);
  return result;
}

function readMeta() {
  try {
    const parsed = JSON.parse(localStorage.getItem(META_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeMeta(patch) {
  const next = { ...readMeta(), ...patch };
  localStorage.setItem(META_KEY, JSON.stringify(next));
  return next;
}

function readAccountMeta(uid) {
  if (!uid) return {};
  return readMeta().accounts?.[uid] || {};
}

function writeAccountMeta(uid, patch) {
  const meta = readMeta();
  const accounts = { ...(meta.accounts || {}) };
  accounts[uid] = { ...(accounts[uid] || {}), ...patch };
  writeMeta({ accounts });
  return accounts[uid];
}

function installationId() {
  const meta = readMeta();
  if (meta.installationId) return meta.installationId;
  const id = globalThis.crypto.randomUUID();
  writeMeta({ installationId: id });
  return id;
}

function phaseLabel(phase) {
  return ({
    unconfigured: 'Local only',
    'signed-out': 'Sign in',
    connecting: 'Connecting',
    saving: 'Saving',
    synced: 'Synced',
    offline: 'Offline',
    conflict: 'Conflict',
    error: 'Sync error'
  })[phase] || 'Local only';
}

function setState(patch) {
  state = { ...state, ...patch };
  state.label = patch.label || phaseLabel(state.phase);
  listeners.forEach((listener) => listener({ ...state }));
  document.dispatchEvent(new CustomEvent('ftrack:cloudStateChanged', {
    detail: { ...state }
  }));
}

function friendlyError(error) {
  const code = String(error?.code || '');
  if (code.includes('invalid-credential')) return 'The email or password is incorrect.';
  if (code.includes('email-already-in-use')) return 'An account already exists for this email.';
  if (code.includes('weak-password')) return 'Use a stronger password with at least six characters.';
  if (code.includes('invalid-email')) return 'Enter a valid email address.';
  if (code.includes('network-request-failed')) return 'Firebase could not be reached. Your local data is safe.';
  return error?.message || 'Cloud synchronization failed.';
}

async function localSnapshot() {
  const data = await DataStore.read();
  return { ...await encodeCloudSnapshot(data), scenarioCount: data.scenarios.length, data };
}

async function recordSyncedRevision(uid, patch, remoteData) {
  let pending = false;
  await DataStore.transaction(current => {
    if (activeUid !== uid) throw new Error('The signed-in account changed.');
    pending = !sameSyncedContent(current, remoteData);
    writeAccountMeta(uid, patch);
    writeMeta({ pending });
    return current;
  }, { source: 'cloud', skipUnchanged: true });
  return pending;
}

async function applyRemoteManifest(manifest, { allowScenarioRemoval = false } = {}) {
  if (!manifest?.activeRevision) throw new Error('The cloud workspace has no active revision.');
  const uid = activeUid;
  const remote = await loadWorkspaceRevision(uid, WORKSPACE_ID, manifest.activeRevision);
  const data = await decodeCloudSnapshot(remote.metadata, remote.chunks);
  const accountMeta = readAccountMeta(uid);
  let base = null, pending = false, mergedCount = 0;
  if (!allowScenarioRemoval && accountMeta.lastSyncedRevision && accountMeta.lastSyncedRevision !== manifest.activeRevision) {
    try {
      const original = await loadWorkspaceRevision(uid, WORKSPACE_ID, accountMeta.lastSyncedRevision);
      base = await decodeCloudSnapshot(original.metadata, original.chunks);
    } catch (error) {
      setState({ phase: 'conflict', pending: true, conflict: { manifest },
        error: 'The common sync history could not be loaded. Both versions are retained. Retry the merge when online, or review the versions.' });
      return;
    }
  }
  try {
    await DataStore.transaction(current => {
      if (activeUid !== uid) throw new Error('The signed-in account changed.');
      let next = { ...data, uiState: current.uiState };
      if (allowScenarioRemoval) {
        localStorage.setItem('ftrack:cloud-merge-recovery:v1', JSON.stringify({ createdAt: new Date().toISOString(), data: current }));
        next = stampWorkspaceChanges(current, next, installationId()).data;
      } else if (base) {
        const merged = mergeWorkspaces(base, current, data);
        next = merged.data; mergedCount = merged.decisions.length;
        const validation = validateAppData(next);
        if (!validation.isValid) {
          const error = new Error('The combined changes do not pass validation. Both versions are retained for review.');
          error.name = 'CloudDestructiveDownloadError'; throw error;
        }
        if (!sameSyncedContent(current, base) && !sameSyncedContent(next, current)) {
          localStorage.setItem('ftrack:cloud-merge-recovery:v1', JSON.stringify({ createdAt: new Date().toISOString(), data: current }));
        }
        pending = !sameSyncedContent(next, data);
      } else if (!allowScenarioRemoval && (readMeta().pending || scenariosMissingFrom(data, current).length)) {
        const error = new Error('The cloud workspace differs from this device and could replace local scenarios or edits. Review the versions before continuing.');
        error.name = 'CloudDestructiveDownloadError';
        throw error;
      }
      return next;
    }, { source: 'cloud' });
  } catch (error) {
    if (!['CloudDestructiveDownloadError', 'UntrackedSyncConflictError', 'EntityIdCollisionError'].includes(error.name)) throw error;
    setState({ phase: 'conflict', pending: Boolean(readMeta().pending), conflict: { manifest }, error: error.message });
    return;
  }
  suppressRemoteRevision = manifest.activeRevision;
  pending = await recordSyncedRevision(uid, {
    lastSyncedRevision: manifest.activeRevision,
    lastSyncedHash: manifest.sha256,
    lastSyncedScenarioCount: data.scenarios.length,
    lastSyncedAt: new Date().toISOString()
  }, data);
  setState({
    phase: 'synced',
    pending,
    conflict: null,
    error: null,
    lastSyncedAt: readAccountMeta(activeUid).lastSyncedAt,
    lastMerge: { resolvedFields: mergedCount, at: new Date().toISOString() }
  });
  document.dispatchEvent(new CustomEvent('ftrack:cloudDataApplied'));
  if (pending) queueSync();
}

async function publishLocal({ expectedRevision, conflictOverride = false } = {}) {
  if (!activeUid) return;
  if (!navigator.onLine) {
    writeMeta({ pending: true });
    setState({ phase: 'offline', pending: true, error: null });
    return;
  }
  if (state.phase === 'conflict' && !conflictOverride) return;

  setState({ phase: 'saving', pending: true, error: null });
  const uid = activeUid;
  const accountMeta = readAccountMeta(uid);
  try {
    const snapshot = await localSnapshot();
    if (!conflictOverride && !snapshot.scenarioCount && accountMeta.lastSyncedRevision && accountMeta.lastSyncedScenarioCount !== 0 &&
        snapshot.sha256 !== accountMeta.lastSyncedHash) {
      const manifest = await getWorkspaceManifest(activeUid, WORKSPACE_ID);
      if (manifest?.activeRevision) {
        setState({ phase: 'conflict', pending: true, conflict: { manifest },
          error: 'This device has no scenarios. Confirm before replacing the cloud workspace, or recover your scenarios.' });
        return;
      }
    }
    const revisionId = await publishWorkspaceRevision({
      uid: activeUid,
      workspaceId: WORKSPACE_ID,
      expectedRevision: expectedRevision === undefined ? accountMeta.lastSyncedRevision || null : expectedRevision,
      snapshot,
      writerId: installationId()
    });
    if (activeUid !== uid) return;
    suppressRemoteRevision = revisionId;
    const lastSyncedAt = new Date().toISOString();
    const pending = await recordSyncedRevision(uid, {
      lastSyncedRevision: revisionId,
      lastSyncedHash: snapshot.sha256,
      lastSyncedScenarioCount: snapshot.scenarioCount,
      lastSyncedAt
    }, snapshot.data);
    // A local/agent edit may have committed while this snapshot was uploading.
    setState({ phase: 'synced', pending, conflict: null, error: null, lastSyncedAt });
    if (pending) queueSync();
  } catch (error) {
    if (activeUid !== uid) return;
    if (error?.name === 'CloudRevisionConflictError') {
      const manifest = await getWorkspaceManifest(activeUid, WORKSPACE_ID);
      writeMeta({ pending: true });
      await applyRemoteManifest(manifest);
      return;
    }
    writeMeta({ pending: true });
    setState({ phase: navigator.onLine ? 'error' : 'offline', pending: true, error: friendlyError(error) });
    throw error;
  }
}

function queueSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    void syncNow();
  }, 900);
}

async function handleManifestChanged(manifest) {
  if (!activeUid || !manifest?.activeRevision) return;
  const uid = activeUid;
  manifest = await getWorkspaceManifest(uid, WORKSPACE_ID) || manifest;
  if (activeUid !== uid) return;
  if (manifest.activeRevision === suppressRemoteRevision) {
    suppressRemoteRevision = null;
    return;
  }
  const accountMeta = readAccountMeta(activeUid);
  if (manifest.activeRevision === accountMeta.lastSyncedRevision) return;
  try {
    setState({ phase: 'connecting', error: null });
    await applyRemoteManifest(manifest);
  } catch (error) {
    setState({ phase: 'error', error: friendlyError(error) });
  }
}

async function beginManifestObservation(uid) {
  manifestUnsubscribe?.();
  manifestUnsubscribe = await observeWorkspaceManifest(
    uid,
    WORKSPACE_ID,
    (manifest) => { void serializedCloud(() => handleManifestChanged(manifest)).catch(error => setState({ phase: 'error', error: friendlyError(error) })); },
    (error) => setState({ phase: 'error', error: friendlyError(error) })
  );
}

async function reconcileSignedInUser(user) {
  activeUid = user.uid;
  const meta = readMeta();
  const accountMeta = readAccountMeta(user.uid);
  setState({
    phase: 'connecting',
    user: { uid: user.uid, email: user.email || '' },
    pending: Boolean(meta.pending),
    lastSyncedAt: accountMeta.lastSyncedAt || null,
    conflict: null,
    error: null
  });

  try {
    const [local, manifest] = await Promise.all([
      localSnapshot(),
      getWorkspaceManifest(user.uid, WORKSPACE_ID)
    ]);
    const action = classifyCloudReconciliation({
      lastSyncedRevision: accountMeta.lastSyncedRevision || null,
      remoteRevision: manifest?.activeRevision || null,
      hasPendingLocalChanges: Boolean(meta.pending),
      localHash: local.sha256,
      remoteHash: manifest?.sha256 || null,
      localIsEmpty: local.scenarioCount === 0,
      lastSyncedScenarioCount: accountMeta.lastSyncedScenarioCount
    });

    if (action === 'already-synced') {
      let baseline = local.data;
      if (local.sha256 !== manifest.sha256) {
        const saved = await loadWorkspaceRevision(user.uid, WORKSPACE_ID, manifest.activeRevision);
        baseline = await decodeCloudSnapshot(saved.metadata, saved.chunks);
      }
      const pending = await recordSyncedRevision(user.uid, {
        lastSyncedRevision: manifest.activeRevision,
        lastSyncedHash: manifest.sha256,
        ...(local.sha256 === manifest.sha256 ? { lastSyncedScenarioCount: local.scenarioCount } : {}),
        lastSyncedAt: accountMeta.lastSyncedAt || new Date().toISOString()
      }, baseline);
      setState({ phase: 'synced', pending, error: null, lastSyncedAt: readAccountMeta(user.uid).lastSyncedAt });
      if (pending) queueSync();
    } else if (action === 'download-remote') {
      await applyRemoteManifest(manifest);
    } else if (action === 'upload-local' || action === 'publish-initial') {
      await publishLocal({ expectedRevision: manifest?.activeRevision || null });
    } else {
      await applyRemoteManifest(manifest);
    }
    await beginManifestObservation(user.uid);
  } catch (error) {
    setState({ phase: navigator.onLine ? 'error' : 'offline', error: friendlyError(error) });
  }
}

async function handleAuthChanged(user) {
  manifestUnsubscribe?.();
  manifestUnsubscribe = null;
  activeUid = user?.uid || null;
  if (!user) {
    const meta = readMeta();
    setState({
      phase: 'signed-out',
      user: null,
      pending: Boolean(meta.pending),
      conflict: null,
      error: null,
      lastSyncedAt: null
    });
    return;
  }
  await serializedCloud(async () => { if (activeUid === user.uid) await reconcileSignedInUser(user); });
}

export async function initializeCloudSync() {
  if (initialized) return getCloudSyncState();
  initialized = true;
  installationId();

  DataStore.subscribeToCommits((commit) => {
    if (commit?.source === 'cloud' || commit?.financialChanged === false) return;
    writeMeta({ pending: true });
    setState({ pending: true });
    if (activeUid && state.phase !== 'conflict') queueSync();
  });
  window.addEventListener('online', () => {
    if (activeUid) void syncNow();
  });
  window.addEventListener('offline', () => {
    if (activeUid) setState({ phase: 'offline', error: null });
  });
  window.addEventListener('storage', event => {
    if (event.key === DataStore.STORAGE_KEY && activeUid) {
      writeMeta({ pending: true }); setState({ pending: true }); queueSync();
    }
  });

  if (!isFirebaseConfigured()) {
    setState({ phase: 'unconfigured', configured: false });
    return getCloudSyncState();
  }

  try {
    await initializeFirebaseCloud();
    authUnsubscribe = await observeFirebaseAuth((user) => void handleAuthChanged(user));
  } catch (error) {
    setState({ phase: 'error', error: friendlyError(error) });
  }
  return getCloudSyncState();
}

export function subscribeCloudSync(listener) {
  listeners.add(listener);
  listener(getCloudSyncState());
  return () => listeners.delete(listener);
}

export function getCloudSyncState() {
  return { ...state };
}

export async function syncNow() {
  if (!activeUid || state.phase === 'conflict') return;
  if (syncPromise) return syncPromise;
  syncPromise = serializedCloud(() => publishLocal()).finally(() => { syncPromise = null; });
  return syncPromise;
}

export async function signInToCloud(email, password) {
  setState({ phase: 'connecting', error: null });
  try {
    await signInFirebase(email.trim(), password);
  } catch (error) {
    setState({ phase: 'signed-out', error: friendlyError(error) });
    throw new Error(friendlyError(error));
  }
}

export async function createCloudAccount(email, password) {
  setState({ phase: 'connecting', error: null });
  try {
    await createFirebaseAccount(email.trim(), password);
  } catch (error) {
    setState({ phase: 'signed-out', error: friendlyError(error) });
    throw new Error(friendlyError(error));
  }
}

export async function resetCloudPassword(email) {
  try {
    await sendFirebasePasswordReset(email.trim());
  } catch (error) {
    throw new Error(friendlyError(error));
  }
}

export async function signOutOfCloud() {
  await signOutFirebase();
}

export async function resolveCloudConflict(choice) {
  if (!activeUid || state.phase !== 'conflict') return;
  const uid = activeUid;
  if (choice === 'merge') {
    return serializedCloud(async () => {
      const manifest = await getWorkspaceManifest(uid, WORKSPACE_ID);
      if (activeUid !== uid) throw new Error('The signed-in account changed.');
      await applyRemoteManifest(manifest);
    });
  }
  if (choice === 'cloud') {
    const manifest = state.conflict?.manifest || await getWorkspaceManifest(uid, WORKSPACE_ID);
    if (activeUid !== uid) throw new Error('The signed-in account changed.');
    await applyRemoteManifest(manifest, { allowScenarioRemoval: true });
    return;
  }
  if (choice === 'local') {
    const manifest = await getWorkspaceManifest(uid, WORKSPACE_ID);
    if (manifest?.activeRevision) {
      const cloud = await loadWorkspaceRevision(uid, WORKSPACE_ID, manifest.activeRevision);
      const remote = await decodeCloudSnapshot(cloud.metadata, cloud.chunks);
      await DataStore.transaction(current => {
        if (activeUid !== uid) throw new Error('The signed-in account changed.');
        return stampWorkspaceChanges(remote, current, installationId()).data;
      });
    }
    if (activeUid !== uid) throw new Error('The signed-in account changed.');
    await publishLocal({
      expectedRevision: manifest?.activeRevision || null,
      conflictOverride: true
    });
    return;
  }
  throw new Error('Unknown cloud conflict resolution choice.');
}

export async function listCloudRecoveryPoints() {
  const uid = activeUid;
  if (!uid) throw new Error('Sign in to view cloud recovery points.');
  const points = await listWorkspaceRevisions(uid, WORKSPACE_ID);
  if (activeUid !== uid) throw new Error('The signed-in account changed.');
  return points;
}

export async function reviewCloudRecoveryPoint(revisionId) {
  const uid = activeUid;
  if (!uid) throw new Error('Sign in to recover scenarios.');
  const cloud = await loadWorkspaceRevision(uid, WORKSPACE_ID, revisionId);
  const snapshot = await decodeCloudSnapshot(cloud.metadata, cloud.chunks);
  const current = await DataStore.read();
  if (activeUid !== uid) throw new Error('The signed-in account changed.');
  const missing = scenariosMissingFrom(current, snapshot);
  const reviewedIds = new Set(missing.map(scenario => scenario.id));
  return {
    count: missing.length,
    exportBackup() {
      if (activeUid !== uid) throw new Error('The signed-in account changed.');
      downloadJsonData(snapshot, 'ftrack-cloud-recovery-backup.json');
    },
    async restore() {
      let count = 0;
      await DataStore.transaction(latest => {
        if (activeUid !== uid) throw new Error('The signed-in account changed.');
        const reviewed = { scenarios: snapshot.scenarios.filter(scenario => reviewedIds.has(scenario.id)) };
        const next = mergeMissingCloudScenarios(latest, reviewed);
        count = next.scenarios.length - latest.scenarios.length;
        return next;
      }, { skipUnchanged: true });
      if (count) {
        document.dispatchEvent(new CustomEvent('ftrack:scenariosRestored', { detail: { count } }));
      }
      return count;
    }
  };
}

export function destroyCloudSync() {
  clearTimeout(syncTimer);
  authUnsubscribe?.();
  manifestUnsubscribe?.();
  listeners.clear();
  initialized = false;
}
