const { test, expect } = require('@playwright/test');
const { gotoFTrack } = require('../helpers/app-data');

// Synthetic cloud only: the real Firebase bundle is never loaded in these tests.
const firebaseStub = `
const KEY = 'ftrack:e2e-cloud';
const read = () => JSON.parse(localStorage.getItem(KEY) || '{"revisions":{},"manifest":null,"next":1}');
const save = value => localStorage.setItem(KEY, JSON.stringify(value));
export const isFirebaseConfigured = () => true;
export const initializeFirebaseCloud = async () => ({});
export const observeFirebaseAuth = async callback => { queueMicrotask(() => callback({uid:'synthetic-user',email:'test@example.invalid'})); return () => {}; };
export const getWorkspaceManifest = async () => read().manifest;
export const loadWorkspaceRevision = async (uid, workspace, id) => { const revision = read().revisions[id]; if (!revision) throw new Error('Missing synthetic revision'); return revision; };
export const observeWorkspaceManifest = async (uid, workspace, callback) => { window.__cloudEmit = callback; queueMicrotask(() => callback(read().manifest)); return () => {}; };
export async function publishWorkspaceRevision({expectedRevision,snapshot}) {
  if (window.__holdUpload) { window.__uploadStarted = true; await new Promise(resolve => { window.__releaseUpload = resolve; }); window.__holdUpload = false; }
  const state = read();
  if ((state.manifest?.activeRevision || null) !== expectedRevision) { const error = new Error('Synthetic revision race'); error.name = 'CloudRevisionConflictError'; throw error; }
  const id = 'revision-' + state.next++;
  const {chunks,data,...metadata} = snapshot;
  state.revisions[id] = {metadata,chunks}; state.manifest = {...metadata,activeRevision:id}; save(state);
  window.__cloudEmit?.(state.manifest); return id;
}
export const listWorkspaceRevisions = async () => [];
export const createFirebaseAccount = async () => {};
export const sendFirebasePasswordReset = async () => {};
export const signInFirebase = async () => {};
export const signOutFirebase = async () => {};
`;
async function ready(page) {
  await page.route('**/js/vendor/firebase-client.bundle.js*', route => route.fulfill({ contentType: 'text/javascript', body: firebaseStub }));
  await gotoFTrack(page);
  await expect.poll(() => page.evaluate(() => Boolean(JSON.parse(localStorage.getItem('ftrack:cloud-sync-meta:v1') || '{}').accounts?.['synthetic-user']?.lastSyncedRevision))).toBe(true);
  await expect.poll(() => page.evaluate(() => typeof window.__cloudEmit)).toBe('function');
}
test('cloud combines a saved browser field with a different remote agent field and publishes both', async ({ page }) => {
  await ready(page);
  await page.evaluate(async () => {
    const store = await import('/js/app/services/storage-service.js');
    const cloud = JSON.parse(localStorage.getItem('ftrack:e2e-cloud'));
    const original = cloud.revisions[cloud.manifest.activeRevision];
    const { decodeCloudSnapshot, encodeCloudSnapshot } = await import('/js/app/services/cloud-snapshot-codec.js');
    const { stampWorkspaceChanges } = await import('/js/shared/workspace-merge.js');
    const base = await decodeCloudSnapshot(original.metadata, original.chunks);
    await store.transaction(data => { data.scenarios[0].accounts[0].name = 'Browser retained name'; return data; });
    const remote = structuredClone(base); remote.scenarios[0].accounts[0].description = 'Agent retained description';
    const next = stampWorkspaceChanges(base, remote, 'remote-agent', Date.now() + 1000).data;
    const { chunks, ...metadata } = await encodeCloudSnapshot(next);
    cloud.revisions['remote-agent'] = { metadata, chunks };
    cloud.manifest = { ...metadata, activeRevision: 'remote-agent' };
    localStorage.setItem('ftrack:e2e-cloud', JSON.stringify(cloud)); window.__cloudEmit(cloud.manifest);
  });
  await expect.poll(() => page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem('ftrack:app-data'));
    return data.scenarios[0].accounts[0].name === 'Browser retained name' && data.scenarios[0].accounts[0].description === 'Agent retained description';
  }).catch(() => false)).toBe(true);
  await expect.poll(() => page.evaluate(() => !JSON.parse(localStorage.getItem('ftrack:cloud-sync-meta:v1')).pending).catch(() => false)).toBe(true);
  const remote = await page.evaluate(async () => {
    const cloud = JSON.parse(localStorage.getItem('ftrack:e2e-cloud'));
    const { decodeCloudSnapshot } = await import('/js/app/services/cloud-snapshot-codec.js');
    const revision = cloud.revisions[cloud.manifest.activeRevision];
    const data = await decodeCloudSnapshot(revision.metadata, revision.chunks);
    return { name: data.scenarios[0].accounts[0].name, description: data.scenarios[0].accounts[0].description };
  });
  expect(remote).toEqual({ name: 'Browser retained name', description: 'Agent retained description' });
});
test('an edit committed during an upload stays pending and is published by the next upload', async ({ page }) => {
  await ready(page);
  await page.evaluate(async () => {
    window.__holdUpload = true;
    const store = await import('/js/app/services/storage-service.js');
    await store.transaction(data => { data.scenarios[0].name = 'First upload'; return data; });
  });
  await expect.poll(() => page.evaluate(() => Boolean(window.__uploadStarted))).toBe(true);
  await page.evaluate(async () => {
    const store = await import('/js/app/services/storage-service.js');
    await store.transaction(data => { data.scenarios[0].description = 'During upload retained'; return data; });
    window.__releaseUpload();
  });
  await expect.poll(() => page.evaluate(async () => {
    const state = JSON.parse(localStorage.getItem('ftrack:e2e-cloud'));
    const revision = state.revisions[state.manifest.activeRevision];
    const { decodeCloudSnapshot } = await import('/js/app/services/cloud-snapshot-codec.js');
    const data = await decodeCloudSnapshot(revision.metadata, revision.chunks);
    return data.scenarios[0].description;
  })).toBe('During upload retained');
});
