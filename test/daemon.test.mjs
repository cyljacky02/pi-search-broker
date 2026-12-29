// The Gateway's own background process, run for real: it starts on demand, outlives its starter, follows code and
// config edits by handing its open Port to a successor, and keeps serving when an update is broken.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { startDaemon } from '../src/daemon.mjs';
import { TestHost, freePort, assertPortAvailable, secret as TOKEN } from './helpers.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting until ${what}`);
    await pause(20);
  }
}

/** A sandbox with its own config, key folder and copy of the broker's code; every daemon in it is killed afterwards. */
async function sandbox(fn) {
  const root = mkdtempSync(join(tmpdir(), 'psb-daemon-'));
  const port = await freePort();
  const configPath = join(root, 'config.json');
  const saveConfig = (gateway = {}) => writeFileSync(configPath, JSON.stringify({ gateway: { host: '127.0.0.1', port, token: TOKEN, ...gateway }, reconcileIntervalMs: 0, accounts: [] }));
  saveConfig();
  mkdirSync(join(root, 'keys'));
  const code = join(root, 'code');
  cpSync(join(REPO, 'src'), join(code, 'src'), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(code, 'package.json'));
  const pids = new Set();
  const health = async () => {
    const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    if (h.pid !== process.pid) pids.add(h.pid);
    return h;
  };
  const status = async () => (await fetch(`http://127.0.0.1:${port}/status`, { headers: { 'x-api-key': TOKEN } })).json();
  const { startDaemon: startCopy } = await import(pathToFileURL(join(code, 'src/daemon.mjs')).href);
  const edit = (name, change) => { const p = join(code, 'src', name); writeFileSync(p, change(readFileSync(p, 'utf8'))); };
  try {
    await fn({ root, port, configPath, saveConfig, health, status, edit, start: (o) => startCopy({ configPath, checkMs: 50, ...o }) });
  } finally {
    await health().catch(() => {});
    for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true });
  }
}

test('A host starts the background Gateway and is its client; it outlives the host and picks up keys saved later', async () => {
  await sandbox(async ({ root, port, configPath, health, status }) => {
    const host = new TestHost({ configPath, env: {}, startDaemon });
    assert.equal((await host.acquire()).role, 'client');
    const { pid } = await health();
    assert.notEqual(pid, process.pid);
    await host.release();
    assert.equal((await health()).pid, pid, 'still serving after the session that started it ended');
    assert.deepEqual((await status()).accounts, []);
    writeFileSync(join(root, 'keys', 'exa.txt'), 'exa-first-key-0123456789\n');
    await until(async () => (await status()).accounts.length === 1, 'the first key is live');
    process.kill(pid, 'SIGTERM');
    await until(() => assertPortAvailable(port).then(() => true), 'SIGTERM releases the Port');
  });
});

test('Hosts starting at the same moment end up sharing one background Gateway', async () => {
  await sandbox(async ({ configPath, health }) => {
    const hosts = Array.from({ length: 5 }, () => new TestHost({ configPath, env: {}, startDaemon }));
    const views = await Promise.all(hosts.map((h) => h.acquire()));
    assert.deepEqual(views.map((v) => v.role), Array(5).fill('client'));
    await health();
    await Promise.all(hosts.map((h) => h.release()));
  });
});

test('Without a usable Node binary the host serves in its own process, as before', async () => {
  await sandbox(async ({ root, configPath }) => {
    writeFileSync(join(root, 'keys', 'exa.txt'), 'exa-first-key-0123456789\n');
    const host = new TestHost({ configPath, env: {}, startDaemon: (o) => startDaemon({ ...o, node: '/nonexistent/node' }) });
    assert.equal((await host.acquire()).role, 'owner');
    assert.match(host.takeNotes().join('\n'), /background/);
    await host.release();
  });
});

test('A code update replaces the process without a failed request; a broken update keeps the old one serving', async () => {
  await sandbox(async ({ start, health, status, edit }) => {
    await start();
    const first = await health();
    let stop = false;
    const failures = [];
    let served = 0;
    const load = Array.from({ length: 20 }, async () => {
      while (!stop) { try { await status(); served++; } catch (err) { failures.push(err.cause?.code ?? err.message); } await pause(5); }
    });
    edit('config.mjs', (s) => s.replace(/VERSION = '[^']+'/, "VERSION = '99.0.0'"));
    const second = await until(async () => { const h = await health(); return h.version === '99.0.0' && h; }, 'the update serves');
    assert.notEqual(second.pid, first.pid);

    edit('broker.mjs', (s) => `${s}\nthis is not javascript`);
    await pause(1000);
    assert.equal((await health()).pid, second.pid, 'a broken update never takes over');
    edit('broker.mjs', (s) => s.replace('\nthis is not javascript', ''));
    edit('config.mjs', (s) => s.replace('99.0.0', '99.0.1'));
    await until(async () => (await health()).version === '99.0.1', 'the repaired update serves');
    stop = true;
    await Promise.all(load);
    assert.ok(served > 100);
    assert.deepEqual(failures, []);
  });
});

test('An update that fails only once it takes over gives the Port back to the old code, without a failed request', async () => {
  for (const fault of ["throw new Error('boom');", 'process.exit(7);']) {
    await sandbox(async ({ root, start, health, status, edit }) => {
      await start();
      const first = await health();
      let stop = false;
      const failures = [];
      const load = Array.from({ length: 20 }, async () => {
        while (!stop) { try { await status(); } catch (err) { failures.push(err.cause?.code ?? err.message); } await pause(5); }
      });
      edit('gateway.mjs', (s) => s.replace('function assemble() {', `function assemble() {\n    ${fault}`));
      await until(() => readFileSync(join(root, 'broker.log'), 'utf8').includes('the successor failed'), 'the takeover failed');
      await pause(200);
      stop = true;
      await Promise.all(load);
      assert.deepEqual(failures, []);
      assert.equal((await health()).pid, first.pid);
    });
  }
});

test('Editing config.json applies too: a new Gateway token, and a new port', async () => {
  await sandbox(async ({ start, saveConfig, port }) => {
    await start();
    const token = 'another-local-secret-with-32-chars-67890';
    saveConfig({ token });
    const as = (p) => async () => (await fetch(`http://127.0.0.1:${p}/status`, { headers: { 'x-api-key': token } })).status === 200;
    await until(as(port), 'the new token is accepted');
    const next = await freePort(port);
    saveConfig({ token, port: next });
    await until(as(next), 'the new port serves');
    const { pid } = await (await fetch(`http://127.0.0.1:${next}/health`)).json();
    await until(() => assertPortAvailable(port).then(() => true), 'the old port is free');
    process.kill(pid, 'SIGKILL');
  });
});

test('--wait takes the Port as soon as another owner releases it', async () => {
  await sandbox(async ({ configPath, root, start, health }) => {
    writeFileSync(join(root, 'keys', 'exa.txt'), 'exa-first-key-0123456789\n');
    const legacy = new TestHost({ configPath, env: {} });
    assert.equal((await legacy.acquire()).role, 'owner');
    const waiting = start({ wait: true });
    await pause(400);
    assert.equal((await health()).pid, process.pid);
    await legacy.release();
    await waiting;
    assert.notEqual((await health()).pid, process.pid);
  });
});
