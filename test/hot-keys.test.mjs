// Key files are state, not startup input: a serving Gateway follows edits without a restart or /reload.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyFolderAt } from '../src/keys.mjs';
import { serve, config, json, keyOf } from './helpers.mjs';

const K = (n) => `exa-hot-key-${n}-0123456789abcdef`;
const settled = () => new Promise((r) => setTimeout(r, 300));
const answer = json.bind(null, { results: [], costDollars: { total: 0.007 } });

async function withKeys(first, fetchImpl, fn) {
  const root = mkdtempSync(join(tmpdir(), 'psb-hot-'));
  const dir = join(root, 'keys');
  mkdirSync(dir);
  const file = join(dir, 'exa.txt');
  writeFileSync(file, first);
  await settled();
  try {
    await serve(config(), fetchImpl, (g) => fn({ ...g, file, dir, search: () => g.post('/exa/search', { query: 'q' }) }), { keyFolder: keyFolderAt(join(root, 'config.json')) });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a key added beside a blocked one serves the next search, by in-place write or atomic rename', async () => {
  for (const save of [writeFileSync, (f, text) => { writeFileSync(`${f}.tmp`, text); renameSync(`${f}.tmp`, f); }]) {
    const upstream = async (_u, o) => (keyOf(o) === K(1) ? json({ error: 'blocked', tag: 'TEAM_BLOCKED' }, 403) : answer());
    await withKeys(K(1), upstream, async ({ search, file, status }) => {
      assert.notEqual((await search()).status, 200);
      save(file, `${K(1)}\n${K(2)}\n`);
      await settled();
      assert.equal((await search()).status, 200);
      assert.deepEqual((await status()).accounts.map((a) => a.status), ['blocked', 'active']);
    });
  }
});

test('a file that is still being written keeps the last Accounts until it settles', async () => {
  await withKeys(K(1), async () => answer(), async ({ search, file, status }) => {
    writeFileSync(file, '');
    assert.equal((await search()).status, 200);
    writeFileSync(file, `${K(1)}\n${K(2)}`);
    await settled();
    assert.equal((await status()).accounts.length, 2);
  });
});

test('removing a key stops new Attempts on it, while its in-flight Attempt settles and stays redacted', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  let started;
  const sent = new Promise((r) => { started = r; });
  const upstream = async (_u, o) => {
    if (keyOf(o) !== K(1)) return answer();
    started();
    await held;
    return json({ error: `bad request for ${K(1)}`, tag: 'INVALID_REQUEST_BODY' }, 400);
  };
  await withKeys(K(1), upstream, async ({ search, file, status }) => {
    const inFlight = search();
    await sent;
    writeFileSync(file, K(2));
    await settled();
    assert.equal((await search()).status, 200);
    release();
    const reply = await inFlight;
    assert.equal(reply.status, 400);
    assert.ok(!(await reply.text()).includes(K(1)));
    assert.equal((await status()).accounts.length, 1);
  });
});

test('an unlistable key folder keeps the last Accounts', { skip: process.getuid?.() === 0 }, async () => {
  await withKeys(K(1), async () => answer(), async ({ search, dir }) => {
    chmodSync(dir, 0o000);
    try { assert.equal((await search()).status, 200); } finally { chmodSync(dir, 0o700); }
  });
});

test('A key added while serving is redacted from Provider errors, also without a recognisable prefix', async () => {
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'; // real Exa keys look like this
  const upstream = async (_u, o) => json({ error: `cannot use ${keyOf(o)} here`, tag: 'INVALID_REQUEST_BODY' }, 400);
  await withKeys(K(1), upstream, async ({ search, file }) => {
    writeFileSync(file, uuid);
    await settled();
    assert.match(await (await search()).text(), /cannot use \[redacted\] here/);
  });
});

test('A Gateway that starts while a key file is being written waits for it to settle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'psb-hot-'));
  mkdirSync(join(root, 'keys'));
  const file = join(root, 'keys', 'exa.txt');
  writeFileSync(file, K(1).slice(0, 14));
  setTimeout(() => writeFileSync(file, K(1)), 50);
  const seen = [];
  try {
    await serve(config(), async (_u, o) => { seen.push(keyOf(o)); return answer(); }, async ({ post }) => {
      assert.equal((await post('/exa/search', { query: 'q' })).status, 200);
      assert.deepEqual(seen, [K(1)]);
    }, { keyFolder: keyFolderAt(join(root, 'config.json')) });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
