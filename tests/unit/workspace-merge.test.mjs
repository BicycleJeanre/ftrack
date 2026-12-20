import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mergeWorkspaces, stampWorkspaceChanges, sameSyncedContent, validSyncMetadata } from '../../js/shared/workspace-merge.js';
import { encodeCloudSnapshot, decodeCloudSnapshot } from '../../js/app/services/cloud-snapshot-codec.js';
import { allocateNextId } from '../../js/shared/app-data-utils.js';
const fixture = () => JSON.parse(readFileSync(new URL('../../e2e/fixtures/frontend-smoke-data.json', import.meta.url)));
function edit(base, writer, time, change) { const next = structuredClone(base); change(next); return stampWorkspaceChanges(base, next, writer, time).data; }
test('different fields on one account and different records merge without losing either edit', () => {
  const base = fixture();
  const local = edit(base, 'web', 1000, data => { data.scenarios[0].accounts[0].name = 'Web name'; });
  const remote = edit(base, 'agent', 2000, data => { data.scenarios[0].accounts[0].description = 'Agent description'; data.scenarios[0].accounts[1].startingBalance = 123; });
  const merged = mergeWorkspaces(base, local, remote).data;
  assert.equal(merged.scenarios[0].accounts[0].name, 'Web name');
  assert.equal(merged.scenarios[0].accounts[0].description, 'Agent description');
  assert.equal(merged.scenarios[0].accounts[1].startingBalance, 123);
  assert.ok(sameSyncedContent(merged, mergeWorkspaces(base, remote, local).data));
  assert.equal(merged.scenarios[0].projection.stale, true);
});
test('only a competing field uses its newest timestamp, not a later timestamp on another field', () => {
  const base = fixture();
  let local = edit(base, 'web', 1000, data => { data.scenarios[0].accounts[0].name = 'Old web'; });
  const remote = edit(base, 'agent', 2000, data => { data.scenarios[0].accounts[0].name = 'New agent'; });
  local = edit(local, 'web', 3000, data => { data.scenarios[0].accounts[0].description = 'Later unrelated description'; });
  const merged = mergeWorkspaces(base, local, remote);
  assert.equal(merged.data.scenarios[0].accounts[0].name, 'New agent');
  assert.equal(merged.data.scenarios[0].accounts[0].description, 'Later unrelated description');
  assert.ok(merged.decisions.some(row => row.winner === 'remote' && row.timestamp === 2000));
});
test('tracked deletion and update use their latest field timestamp; no stale resurrection or array-index matching', () => {
  const base = fixture();
  const local = edit(base, 'web', 2000, data => { data.scenarios[0].accounts.splice(0, 1); });
  const remote = edit(base, 'agent', 1000, data => { data.scenarios[0].accounts[0].name = 'Older edit'; });
  const deleted = mergeWorkspaces(base, local, remote).data;
  assert.ok(!deleted.scenarios[0].accounts.some(item => item.id === base.scenarios[0].accounts[0].id));
  const newer = edit(base, 'agent', 3000, data => { data.scenarios[0].accounts[0].name = 'Restored by later edit'; });
  assert.equal(mergeWorkspaces(base, local, newer).data.scenarios[0].accounts.find(item => item.id === base.scenarios[0].accounts[0].id).name, 'Restored by later edit');
});
test('separate payment lines merge and recompute their total rather than dropping a payment', () => {
  const base = fixture();
  base.scenarios[0].transactionOccurrences = [{ id: 9900, occurrenceKey: 'occurrence:9900', status: 'actual', lineItems: [], actualAmount: 0 }];
  const local = edit(base, 'web', 1000, data => { data.scenarios[0].transactionOccurrences[0].lineItems = [{ id: 'web-line', amount: 40 }]; data.scenarios[0].transactionOccurrences[0].actualAmount = 40; });
  const remote = edit(base, 'agent', 2000, data => { data.scenarios[0].transactionOccurrences[0].lineItems = [{ id: 'agent-line', amount: 60 }]; data.scenarios[0].transactionOccurrences[0].actualAmount = 60; });
  const occurrence = mergeWorkspaces(base, local, remote).data.scenarios[0].transactionOccurrences[0];
  assert.equal(occurrence.lineItems.length, 2); assert.equal(occurrence.actualAmount, 100);
});
test('legacy overlapping edits are not guessed; timestamp history survives cloud and validates', async () => {
  const base = fixture(), local = structuredClone(base), remote = structuredClone(base);
  local.scenarios[0].name = 'Local'; remote.scenarios[0].name = 'Remote';
  assert.throws(() => mergeWorkspaces(base, local, remote), /no reliable field timestamps/);
  const tracked = edit(base, 'web', 1000, data => { data.scenarios[0].name = 'Tracked'; });
  const encoded = await encodeCloudSnapshot(tracked);
  assert.deepEqual((await decodeCloudSnapshot(encoded, encoded.chunks)).syncMetadata, tracked.syncMetadata);
  assert.equal(validSyncMetadata({ version: 1, fields: { broken: { at: -1, writer: '' } } }), false);
});
test('UI navigation never becomes a financial edit and wall-clock rollback cannot reverse local edits', () => {
  const base = fixture();
  const first = edit(base, 'web', 2000, data => { data.scenarios[0].name = 'First'; });
  const second = edit(first, 'web', 1000, data => { data.scenarios[0].name = 'Second'; });
  const key = JSON.stringify(['scenarios', `@${JSON.stringify(base.scenarios[0].id)}`, 'name']);
  assert.equal(second.syncMetadata.fields[key].at, 2001);
  const nav = structuredClone(second); nav.uiState.lastWorkflowId = 'projections-detail';
  assert.equal(stampWorkspaceChanges(second, nav, 'web', 4000).changed, false);
});
test('Workshop variable ranges and independent period records use stable keys, not whole-array replacement', () => {
  const base = fixture();
  base.scenarios[0].planning = { testRanges: [{ variable: 'count', start: 1 }, { variable: 'fee', start: 100 }] };
  base.scenarios[0].baselinePeriods = [];
  const local = edit(base, 'web', 1000, data => {
    data.scenarios[0].planning.testRanges[0].start = 2;
    data.scenarios[0].baselinePeriods.push({ startDate: '2026-01-01', endDate: '2026-01-31', periodTypeId: 3 });
  });
  const remote = edit(base, 'agent', 2000, data => {
    data.scenarios[0].planning.testRanges[1].start = 200;
    data.scenarios[0].baselinePeriods.push({ startDate: '2026-02-01', endDate: '2026-02-28', periodTypeId: 3 });
  });
  const scenario = mergeWorkspaces(base, local, remote).data.scenarios[0];
  assert.deepEqual(scenario.planning.testRanges.map(row => row.start), [2, 200]);
  assert.equal(scenario.baselinePeriods.length, 2);
});
test('independent allocators do not reuse sequential IDs; existing identities are not changed', () => {
  const existing = [{ id: 1 }, { id: 2 }], ids = new Set();
  for (let i = 0; i < 1000; i++) { const id = allocateNextId(existing); assert.ok(Number.isSafeInteger(id) && id > 0); ids.add(id); }
  assert.equal(ids.size, 1000); assert.ok(!ids.has(1) && !ids.has(2));
  assert.deepEqual(existing, [{ id: 1 }, { id: 2 }]);
});
