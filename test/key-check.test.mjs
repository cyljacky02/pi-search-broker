// A key is checked when it appears, without spending credit, and a Provider with no working key is announced.
// Replies recorded live on 2026-12-29: Exa answers an empty /search body with 400 INVALID_REQUEST_BODY for a working
// key, 403 TEAM_BLOCKED for a blocked one and 401 INVALID_API_KEY for an unknown one; Tavily /usage answers 401.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyFolderAt } from '../src/keys.mjs';
import { validateConfig } from '../src/config.mjs';
import { createExtension } from '../extension/index.js';
import { serve, json, keyOf, secret } from './helpers.mjs';

const GOOD = 'exa-good-key-0123456789';
const BLOCKED = 'exa-blocked-key-0123456789';
const BOGUS = 'exa-bogus-key-0123456789';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const exaReply = (key) => ({
  [GOOD]: () => json({ requestId: 'r1', error: 'Invalid request body', tag: 'INVALID_REQUEST_BODY' }, 400),
  [BLOCKED]: () => json({ requestId: 'r2', error: 'Your team is not permitted', tag: 'TEAM_BLOCKED' }, 403),
  [BOGUS]: () => json({ requestId: 'r3', error: 'Invalid API key.', tag: 'INVALID_API_KEY' }, 401)
}[key]());

async function gatewayWith(files, fetchImpl, fn) {
  const root = mkdtempSync(join(tmpdir(), 'psb-check-'));
  mkdirSync(join(root, 'keys'));
  const save = (name, text) => writeFileSync(join(root, 'keys', name), text);
  for (const [name, text] of Object.entries(files)) save(name, text);
  await pause(300);
  const cfg = validateConfig({ gateway: { host: '127.0.0.1', port: 19473, token: secret }, accounts: [] });
  try { await serve(cfg, fetchImpl, (g) => fn({ ...g, save }), { keyFolder: keyFolderAt(join(root, 'config.json')), reconcileFetch: fetchImpl }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}
const byStatus = async (status) => (await status()).accounts.map((a) => a.status);
async function eventually(check, expected) {
  for (let i = 0; i < 100; i++) { try { assert.deepEqual(await check(), expected); return; } catch { await pause(20); } }
  assert.deepEqual(await check(), expected);
}

test('New Exa keys are checked once with an unbilled request; blocked and unknown ones are disabled before any search', async () => {
  const sent = [];
  const upstream = async (url, o) => { sent.push([url, o.method, o.body]); return exaReply(keyOf(o)); };
  await gatewayWith({ 'exa.txt': GOOD }, upstream, async ({ status, save }) => {
    await eventually(async () => sent.length, 1);
    assert.deepEqual(sent[0], ['https://api.exa.ai/search', 'POST', '{}']);
    save('exa.txt', `${GOOD}\n${BLOCKED}\n${BOGUS}`);
    await pause(300);
    await eventually(() => byStatus(status), ['active', 'blocked', 'auth']);
    await status();
    assert.equal(sent.length, 3, 'one check per key');
    const [good] = (await status()).accounts;
    assert.equal(good.requests + good.failures, 0, 'a check is not an Attempt');
    assert.equal(good.balance.spentThisMonth, 0);
  });
});

test('A check that proves nothing about the key leaves it usable', async () => {
  for (const reply of [() => json({}, 500), () => json({}, 429), () => { throw new TypeError('fetch failed'); }]) {
    let calls = 0;
    await gatewayWith({ 'exa.txt': GOOD }, async () => { calls++; return reply(); }, async ({ status }) => {
      await eventually(async () => calls, 1);
      await pause(20);
      assert.deepEqual(await byStatus(status), ['active']);
    });
  }
});

test('A Tavily key that /usage rejects with 401 is disabled', async () => {
  await gatewayWith({ 'tavily.txt': 'tvly-bogus-0123456789' }, async () => json({ detail: { error: 'Unauthorized: missing or invalid API key.' } }, 401), async ({ status }) => {
    await eventually(() => byStatus(status), ['auth']);
  });
});

test('Status carries the current key-file problems, including those from an edit while serving', async () => {
  await gatewayWith({ 'exa.txt': GOOD }, async (_u, o) => exaReply(keyOf(o)), async ({ status, save }) => {
    assert.deepEqual((await status()).keyWarnings, []);
    save('exa.txt', `${GOOD}\nshort`);
    await pause(300);
    assert.match((await status()).keyWarnings.join(), /keys\/exa\.txt: line 2 skipped/);
    save('exa.txt', GOOD);
    await pause(300);
    assert.deepEqual((await status()).keyWarnings, []);
  });
});

/** The extension with a stand-in host whose status the test sets. */
async function session(first, notes = []) {
  let snapshot = first;
  const view = { role: 'client', issue: null, control: { mode: 'http', status: async () => snapshot } };
  const host = { view, acquire: async () => view, ensure: async () => view, release: async () => {}, takeNotes: () => notes };
  const handlers = {};
  createExtension({ getHost: () => host })({ on: (e, f) => { handlers[e] = f; }, registerCommand: () => {} });
  const notices = [];
  let footer;
  const ctx = { hasUI: true, ui: { notify: (m) => notices.push(m), setStatus: (_k, t) => { footer = t; } } };
  await handlers.session_start({}, ctx);
  return { notices, footer: () => footer, async search(next = snapshot) { snapshot = next; await handlers.tool_execution_end({ toolName: 'web_search' }, ctx); } };
}
const account = (id, provider, status, extra = {}) => ({ id, provider, status, available: null, lastErrorTag: null, retryAt: null, ...extra });
const tavilyOk = account('tavily-1', 'tavily', 'active', { available: 10 });
const snap = (...accounts) => ({ accounts, keyWarnings: [], background: true });

test('Each session is told once when a Provider has no working key, and again only after it recovered', async () => {
  const down = snap(account('exa-1', 'exa', 'blocked', { lastErrorTag: 'TEAM_BLOCKED' }), tavilyOk);
  const up = snap(account('exa-1', 'exa', 'active'), tavilyOk);
  const s = await session(down);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0], /Exa.*no working key.*exa-1 blocked \(TEAM_BLOCKED\).*keys\/exa\.txt/s);
  assert.match(s.footer(), /exa DOWN \(0\/1\) · tavily 10cr \(1\/1\)$/);
  await s.search();
  assert.equal(s.notices.length, 1);
  await s.search(up);
  assert.equal(s.notices.length, 1);
  await s.search(down);
  assert.equal(s.notices.length, 2);
});

test('A short cooldown is not an outage; no keys at all and new key-file problems are announced', async () => {
  const s = await session(snap(account('exa-1', 'exa', 'cooldown'), tavilyOk));
  assert.deepEqual(s.notices, []);
  await s.search({ ...snap(tavilyOk), keyWarnings: ['keys/exa.txt: line 2 skipped (not a usable key)'] });
  await s.search();
  assert.deepEqual(s.notices, ['Search broker: keys/exa.txt: line 2 skipped (not a usable key)']);
  await s.search(snap());
  assert.match(s.notices[1], /no API keys yet.*exa\.txt/s);
});

test('A key-file problem the host already reported at startup is not repeated from status', async () => {
  const warning = 'keys/exa.txt: line 2 skipped';
  const s = await session({ ...snap(tavilyOk), keyWarnings: [warning] }, [`Search broker: ${warning}`]);
  assert.deepEqual(s.notices, [`Search broker: ${warning}`]);
});

test('Saving again while a new key is being checked does not lose the answer', async () => {
  let answer;
  const upstream = () => new Promise((resolve) => { answer = () => resolve(json({ detail: 'no' }, 401)); });
  await gatewayWith({ 'tavily.txt': 'tvly-bogus-0123456789' }, upstream, async ({ status, save }) => {
    await eventually(async () => typeof answer, 'function');
    const first = answer;
    save('tavily.txt', '# a comment\ntvly-bogus-0123456789');
    await pause(300);
    await status();
    first();
    await eventually(() => byStatus(status), ['auth']);
  });
});

test('A key whose configured credit is spent is an outage too', async () => {
  const s = await session(snap(account('exa-1', 'exa', 'active', { available: 0 }), tavilyOk));
  assert.match(s.notices[0], /Exa.*exa-1 out of credit/s);
});

test('A session that joined a broker inside an older pi session is told how to move it', async () => {
  const s = await session({ accounts: [tavilyOk] });
  assert.match(s.notices[0], /older pi session.*cli\.mjs daemon/s);
});
