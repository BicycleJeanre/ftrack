import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as Store from '../../js/app/services/storage-service.js';
import * as Notes from '../../js/app/managers/scenario-note-manager.js';
import * as Scenario from '../../js/app/managers/scenario-manager.js';
import { migrateAppData } from '../../js/shared/migration-utils.js';
import { sanitizeAppDataForWrite, CURRENT_SCHEMA_VERSION } from '../../js/shared/app-data-utils.js';
import { noteTargetInfo, validateScenarioNotes } from '../../js/shared/scenario-notes.js';
import { encodeCloudSnapshot, decodeCloudSnapshot } from '../../js/app/services/cloud-snapshot-codec.js';
import { validateAppData } from '../../js/app/services/validation-service.js';
import { runAgentEngine } from '../../js/app/services/agent-engine.js';

const memory = new Map();
globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
const fixture = () => sanitizeAppDataForWrite(JSON.parse(readFileSync(new URL('../../e2e/fixtures/frontend-smoke-data.json', import.meta.url))));

test('general and field notes CRUD preserve financial data and survive cloud/export/duplication', async () => {
  const data = fixture(), scenario = data.scenarios[0], id = scenario.id;
  await Store.write(data);
  await Notes.create(id, { text: 'Working assumption' });
  await Notes.create(id, { text: '<b>Plain text only</b>', target: { kind: 'account', id: scenario.accounts[0].id, field: 'startingBalance' } });
  let saved = await Store.read();
  assert.equal(saved.scenarios[0].notes.length, 2);
  const { notes, ...unchanged } = saved.scenarios[0];
  const { notes: originalNotes, ...original } = scenario;
  assert.deepEqual(unchanged, original);
  await Notes.update(id, notes[0].id, { text: 'Revised assumption' });
  saved = await Store.read();
  const encoded = await encodeCloudSnapshot(saved, { chunkBytes: 1024 });
  const decoded = await decodeCloudSnapshot(encoded, encoded.chunks);
  assert.deepEqual(decoded.scenarios[0].notes, saved.scenarios[0].notes);
  assert.equal(validateAppData(decoded).isValid, true);
  await Scenario.duplicate(id, 'Copy with notes');
  assert.deepEqual((await Store.read()).scenarios.at(-1).notes, saved.scenarios[0].notes);
  await Notes.remove(id, notes[0].id);
  assert.equal((await Store.read()).scenarios[0].notes.length, 1);
});

test('missing links retain readable notes, while new missing links and invalid text are rejected', async () => {
  const data = fixture(), s = data.scenarios[0];
  await Store.write(data);
  await assert.rejects(() => Notes.create(s.id, { text: ' ', target: null }), /characters/);
  await assert.rejects(() => Notes.create(s.id, { text: 'x', target: { kind: 'account', id: 'missing' } }), /existing item/);
  await Notes.create(s.id, { text: 'Keep this context', target: { kind: 'account', id: s.accounts[0].id, field: 'description' } });
  const saved = await Store.read(), note = saved.scenarios[0].notes[0];
  saved.scenarios[0].accounts = [];
  assert.equal(noteTargetInfo(saved.scenarios[0], note.target).exists, false);
  assert.equal(validateScenarioNotes(saved.scenarios[0].notes).length, 0);
  assert.equal(sanitizeAppDataForWrite(saved).scenarios[0].notes[0].text, 'Keep this context');
  assert.ok(validateScenarioNotes([{ ...note, target: { kind: 'account', id: '1', field: 'a[0]' } }]).length);
});

test('schema 47 upgrade adds notes without changing financial records or zero amounts', () => {
  const old = fixture(); old.schemaVersion = 47;
  delete old.scenarios[0].notes;
  old.scenarios[0].transactions[0].amount = 0;
  const original = structuredClone(old);
  const next = migrateAppData(old);
  assert.equal(next.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.deepEqual(next.scenarios[0].notes, []);
  assert.deepEqual(next.scenarios[0].accounts, old.scenarios[0].accounts);
  assert.deepEqual(next.scenarios[0].transactions, old.scenarios[0].transactions);
  assert.deepEqual(next.scenarios[0].transactionOccurrences, old.scenarios[0].transactionOccurrences);
  assert.deepEqual(old, original);
  next.scenarios[0].notes = [{ id: 'bad', text: '', createdAt: 'invalid', updatedAt: 'invalid' }];
  assert.equal(validateAppData(next).isValid, false);
});

test('agent notes commands use proposal workflow without changing source data', async () => {
  const data = fixture(), before = structuredClone(data);
  const result = await runAgentEngine(data, { kind: 'prepare', operations: [
    { operation: 'note.create', args: [data.scenarios[0].id, { text: 'Discuss assumptions' }] }
  ] });
  assert.equal(result.applicable, true);
  assert.equal(result.data.scenarios[0].notes[0].text, 'Discuss assumptions');
  assert.deepEqual(data, before);
  const read = await runAgentEngine(result.data, { kind: 'read', resource: 'notes', scenarioId: data.scenarios[0].id });
  assert.equal(read.length, 1);
});

test('generated occurrence notes become unavailable if their rule schedule moves', () => {
  const s = fixture().scenarios[0];
  s.transactionOccurrences = [];
  const target = { kind: 'occurrence', id: 'tx:1002|date:2026-01-10|role:none', field: 'plannedAmount' };
  assert.equal(noteTargetInfo(s, target).exists, true);
  s.transactions.find(row => row.id === 1002).recurrence.startDate = '2026-02-10';
  assert.equal(noteTargetInfo(s, target).exists, false);
});

test('Workshop flow field links use retained identities, not row positions or names', () => {
  const data = fixture(), s = data.scenarios[0];
  s.planning.businessModel = { flows: [
    { id: 'first', name: 'Rent', kind: 'cost', model: 'fixed', rate: '200' },
    { id: 'second', name: 'Fees', kind: 'cost', model: 'fixed', rate: '100' }
  ] };
  const target = { kind: 'scenario', id: null, field: 'planning.businessModel.flows.flow_second.rate' };
  const next = sanitizeAppDataForWrite(data).scenarios[0];
  next.planning.businessModel.flows.reverse();
  assert.equal(noteTargetInfo(next, target).exists, true);
  assert.match(noteTargetInfo(next, target).label, /Fees/);
  next.planning.businessModel.flows = next.planning.businessModel.flows.filter(flow => flow.id !== 'second');
  assert.equal(noteTargetInfo(next, target).exists, false);
});
