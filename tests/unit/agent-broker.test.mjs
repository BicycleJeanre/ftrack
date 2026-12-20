import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createAgentBroker, createPairingStore, getAgentRuntimeDirectory } from '../../scripts/lib/ftrack-agent-broker.mjs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('broker credentials have the same runtime path under sanitized MCP subprocess environments', () => {
  const script = 'import {getAgentRuntimeDirectory} from ' +
    JSON.stringify(new URL('../../scripts/lib/ftrack-agent-broker.mjs', import.meta.url).href) +
    '; console.log(getAgentRuntimeDirectory());';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'TMPDIR'));
  const child = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' }).trim();
  assert.equal(child, getAgentRuntimeDirectory());
});

test('six-month browser pairing survives released leases and helper restarts, then expires or revokes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ftrack-pairing-test-'));
  const port = 18766, origin = 'http://localhost:8000';
  let clock = Date.UTC(2026, 0, 15), broker;
  const start = async () => {
    const store = await createPairingStore(directory);
    broker = createAgentBroker({ port, origins: [origin], savedPairing: store.pairing,
      persistPairing: store.save, now: () => clock });
    await new Promise(resolve => broker.server.listen(port, '127.0.0.1', resolve));
  };
  const stop = () => new Promise(resolve => { broker.server.once('close', resolve); broker.close(); });
  const send = (route, token, pageId = 'first', source = origin) => fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST', headers: { Origin: source, 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ pageId })
  });
  const pair = async () => {
    const status = await broker.call('ftrack_status');
    return (await fetch(`http://127.0.0.1:${port}/pair`, { method: 'POST', headers: { Origin: origin },
      body: JSON.stringify({ code: status.pairingCode }) })).json();
  };
  try {
    await start();
    const paired = await pair();
    assert.equal(paired.expiresAt, Date.UTC(2026, 6, 15));
    assert.equal((await stat(path.join(directory, 'browser-pairing.json'))).mode & 0o077, 0);
    assert.equal((await send('/poll', paired.token)).status, 200);
    assert.equal((await send('/poll', paired.token, 'other')).status, 409);
    assert.equal((await send('/release', paired.token)).status, 200);
    assert.equal((await send('/poll', paired.token, 'reloaded')).status, 200);
    assert.equal((await send('/poll', paired.token, 'other', 'https://evil.example')).status, 403);
    await stop();
    clock = Date.UTC(2026, 6, 14);
    await start();
    assert.equal((await send('/poll', paired.token, 'after-restart')).status, 200);
    clock = paired.expiresAt;
    assert.equal((await send('/poll', paired.token, 'after-restart')).status, 401);
    const replacement = await pair();
    assert.notEqual(replacement.token, paired.token);
    assert.equal((await send('/disconnect', replacement.token)).status, 200);
    await stop(); await start();
    assert.equal((await send('/poll', replacement.token)).status, 401);
  } finally { if (broker?.server.listening) await stop(); await rm(directory, { recursive: true, force: true }); }
});

test('broker binds loopback, rejects hostile origins, pairs one tab, and requires separate agent credentials', async () => {
  const port = 18765;
  const origin = 'http://localhost:8000';
  const broker = createAgentBroker({ port, origins: [origin], timeoutMs: 300 });
  await new Promise(resolve => broker.server.listen(port, '127.0.0.1', resolve));
  const send = (route, body, token, source = origin) => fetch('http://127.0.0.1:' + port + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(source ? { Origin: source } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body)
  });
  try {
    assert.equal(broker.server.address().address, '127.0.0.1');
    assert.equal((await send('/pair', {}, null, 'https://evil.example')).status, 403);
    assert.equal((await send('/agent', { tool: 'ftrack_status' }, null, null)).status, 401);
    const status = await broker.call('ftrack_status');
    const paired = await (await send('/pair', { code: status.pairingCode })).json();
    assert.ok(paired.token);
    assert.equal((await send('/poll', { pageId: 'page1' }, paired.token)).status, 200);
    assert.equal((await send('/poll', { pageId: 'page2' }, paired.token)).status, 409);
    assert.equal((await send('/pair', { code: status.pairingCode })).status, 401);
    const result = broker.call('ftrack_read', { resource: 'scenarios' });
    const { job } = await (await send('/poll', { pageId: 'page1' }, paired.token)).json();
    assert.equal(job.tool, 'ftrack_read');
    assert.equal((await send('/result', { pageId: 'page2', id: job.id, result: [] }, paired.token)).status, 409);
    await send('/result', { pageId: 'page1', id: job.id, result: ['ok'] }, paired.token);
    assert.deepEqual(await result, ['ok']);
    await assert.rejects(() => broker.call('ftrack_read'), /timed out/);
    await send('/disconnect', { pageId: 'page1' }, paired.token);
    assert.equal((await broker.call('ftrack_status')).connected, false);
    assert.equal((await send('/poll', { pageId: 'page1' }, paired.token)).status, 401);
  } finally { broker.close(); }
});
