import { createServer } from 'node:http';
import { Server as NetServer } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { createAccountPool, StateNotSaved } from './pool.mjs';
import { memoryStore } from './pool/store.mjs';
import { SERVICE_NAME, VERSION, TOKEN_ENV, secretsOf, resolveAccountCredentials, isPlaceholderSource } from './config.mjs';
import { noKeyFolder } from './keys.mjs';
import { ROUTES, redact } from './providers.mjs';
import { createBalanceChecks, checkKey } from './reconcile.mjs';
import { createBroker, CLIENT_CLOSED } from './broker.mjs';
import { baseUrl, serveAdmin } from './control.mjs';
import { quietLogger } from './log.mjs';
import { realClock } from './clock.mjs';

function suppliedToken(req) {
  const headerKey = req.headers['x-api-key'];
  const headerAuth = req.headers.authorization;
  return (typeof headerKey === 'string' ? headerKey : typeof headerAuth === 'string' ? headerAuth.replace(/^Bearer\s+/i, '') : '').trim();
}
function isAuthorized(req, secret) {
  const expected = Buffer.from(secret);
  const actual = Buffer.from(suppliedToken(req));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function unauthorizedHint(req) {
  // pi-web-access classifies 401 as "auth" (no fallback). Explain the usual cause without echoing anything back.
  const token = suppliedToken(req);
  return /^(tvly-|exa-)/i.test(token) || token.length === 36
    ? `A provider API key was sent to the local broker. Configure pi-web-access with the broker token instead ("exaApiKey": "$${TOKEN_ENV}"), and unset EXA_API_KEY / TAVILY_API_KEY / TAVILY_API_KEY_n.`
    : 'Missing or wrong local broker token.';
}
function reply(res, code, data) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    // One request per connection: a kept-alive one could be reused at the moment a successor takes over, and fail.
    connection: 'close'
  });
  res.end(JSON.stringify(data));
}
function replyHealth(res) {
  return reply(res, 200, { ok: true, service: SERVICE_NAME, version: VERSION, pid: process.pid });
}
async function readBody(req, maxBytes = 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected JSON object');
    return body;
  } catch {
    throw Object.assign(new Error('Expected valid JSON object'), { statusCode: 400 });
  }
}

/** The key-file Accounts that can serve beside `fromConfig`, and key-free notes about skipped files, lines and keys. */
function keyFileAccounts(keyFolder, fromConfig) {
  const files = keyFolder.read();
  const owners = new Map(fromConfig.map((a) => [a.apiKey, a.id]));
  const ids = new Set(fromConfig.map((a) => a.id));
  const notes = [...files.warnings];
  const fromKeyFiles = [];
  for (const account of files.accounts) {
    const origin = files.origins.get(account.id);
    if (owners.has(account.apiKey)) notes.push(`${origin} skipped: its key is already used by ${owners.get(account.apiKey)} in config.json`);
    else if (ids.has(account.id)) notes.push(`${origin} skipped: config.json already has an Account named ${account.id}`);
    else fromKeyFiles.push(account);
  }
  return { fromKeyFiles, notes };
}

/**
 * Every Account a starting Gateway serves: config.json Accounts with resolved credentials, then key-file Accounts.
 * Placeholder Accounts (config.json keys that are still example values) never serve; once key files add an Account
 * they are `replaced` (the caller removes them from config.json). A key-file key already used in config.json is
 * skipped. Records the key-file Accounts in the key index. There may be none yet: the first key saved is picked up live.
 * Returns { accounts, fromConfig, replaced, notes } (notes are key-free).
 */
function accountsToServe(config, keyFolder, secretOptions) {
  const placeholders = config.accounts.filter((a) => isPlaceholderSource(a.apiKey)).map((a) => a.id);
  const fromConfig = resolveAccountCredentials({ ...config, accounts: config.accounts.filter((a) => !placeholders.includes(a.id)) }, secretOptions).accounts;
  const { fromKeyFiles, notes } = keyFileAccounts(keyFolder, fromConfig);
  // Only key-file Accounts that actually serve replace the placeholders; until then they stay, not set up.
  const replaced = fromKeyFiles.length ? placeholders : [];
  if (!replaced.length) for (const id of placeholders) notes.push(`${id} in config.json is not set up: its key is still an example value`);
  const accounts = [...fromConfig, ...fromKeyFiles];
  notes.push(...keyFolder.saveIndex(fromKeyFiles));
  return { accounts, fromConfig, replaced, notes };
}

const SHUTTING_DOWN = 'Gateway is shutting down';
/** Pause between Accounts when syncing all balances, so a pool of keys does not ask a Provider all at once. */
const BALANCE_SYNC_SPACING_MS = 250;
/** A key file changed more recently than this may still be half written: keep the last Accounts until it settles. */
const KEY_SETTLE_MS = 250;
const isFresh = (changedAt) => Math.abs(Date.now() - changedAt) < KEY_SETTLE_MS; // file times are real time, not `clock`
/** When to ask again after a key check that proved nothing (Provider or network trouble). */
const KEY_CHECK_RETRY_MS = 60 * 1000;
/** How long a hand-off waits for accepted connections that never send a request. */
const HAND_OFF_PATIENCE_MS = 2000;
const shuttingDown = () => Object.assign(new Error(SHUTTING_DOWN), { statusCode: 503 });

/**
 * Admission for everything the Gateway does: run() admits a task and keeps it until it settles; close() refuses new
 * work at once and resolves when everything admitted has settled, including work admitted while it waits.
 */
function createGate() {
  const inFlight = new Set();
  let open = true;
  return {
    get size() { return inFlight.size; },
    get open() { return open; },
    run(task) {
      if (!open) return Promise.reject(shuttingDown());
      const work = Promise.resolve().then(task);
      const forget = () => inFlight.delete(work);
      inFlight.add(work);
      work.then(forget, forget);
      return work;
    },
    async close() {
      open = false;
      while (inFlight.size) await Promise.allSettled([...inFlight]);
    }
  };
}

/**
 * The loopback HTTP endpoint pi-web-access sends Exa and Tavily requests to. A Gateway serves once:
 *   start({ port?, host?, handle?, unref? }) -> { port, url, notes }
 *                                                    bind the Port, read key files and resolve credentials, load the
 *                                                    Account pool and serve; notes are key-free messages for the user
 *   stop()                                           refuse new work, cancel balance checks, let in-flight work
 *                                                    settle, release the Port
 *   handOff() -> { flushed }                         stop accepting, serve what was accepted, then stop(); connections
 *                                                    made meanwhile wait for whoever else holds the listening socket.
 *                                                    `flushed` resolves when the last reply is fully sent
 *   handle, activity()                               the listening socket, and { inFlight, lastRequestAt }
 *   control                                          broker control for this process (see control.mjs)
 *
 * @param store           account pool state store (default: in memory; the host and CLI pass a fileStore)
 * @param reconcileFetch  fetch for provider balance endpoints (default: the real fetch)
 * @param clock           { now, sleep, timeout } (see clock.mjs) for everything the Gateway builds
 * @param secretOptions   environment and command runner for Account credentials, resolved only after binding the Port
 * @param keyFolder       key files to read after binding the Port (keys.mjs keyFolderAt; default: none)
 * @param logger          optional (line) => void
 * @param background      this is the background process (daemon.mjs), not a pi session: shown in status
 */
export function createGateway(config, {
  store = memoryStore(), fetchImpl = fetch, reconcileFetch = fetch, clock = realClock, secretOptions = {}, keyFolder = noKeyFolder, logger = null, background = false
} = {}) {
  const log = quietLogger(logger);
  const now = () => clock.now(); // called through the clock, so an adapter's methods may rely on `this`
  const gate = createGate();
  const cancelChecks = new AbortController(); // balance syncs are cancelled when the Gateway stops; the last report stays
  let checkNewKeys = () => {}; // asks Providers about Accounts they never answered for, once serving with syncing on
  let syncBalances = () => {}; // (accountId?) => void once serving with syncing on (reconcileIntervalMs)
  let serving = null; // what the Gateway runs once it owns the Port: { pool, broker, balanceChecks }
  let timer = null;
  let lastRequestAt = Date.now();
  let starting = null;
  let stopping = null;

  function statKeys() {
    try { return keyFolder.stat(); } catch { return null; } // a missing folder: nothing to compare, keep what we have
  }

  /** Wait out a key file that is being written right now, so a partial key is never read. */
  async function keysSettled() {
    for (let tries = 0; tries < 20; tries++) {
      if (!isFresh(statKeys()?.changedAt ?? 0)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // Read key files, resolve credentials and construct the writing Account pool only after the Port is bound.
  function assemble() {
    // Stat before reading: an edit in between leaves an old signature, so the next request reads again.
    let seen = statKeys();
    const { accounts, fromConfig, replaced, notes } = accountsToServe(config, keyFolder, secretOptions);
    const secrets = secretsOf({ ...config, accounts });
    try {
      const requestBalanceSync = config.reconcileIntervalMs ? (id) => syncBalances(id) : null;
      const pool = createAccountPool(accounts, { store, now, logger, requestBalanceSync });
      const balanceChecks = createBalanceChecks({
        accounts, pool, fetchImpl: reconcileFetch, now, signal: cancelChecks.signal, spacingMs: BALANCE_SYNC_SPACING_MS
      });
      const broker = createBroker({ pool, limits: config, secrets, fetchImpl, clock });
      let keyWarnings = [...notes];
      // The Account pool loaded and saved: only now do placeholders leave config.json for good.
      notes.push(...keyFolder.removePlaceholders(replaced));

      /**
       * Key files are state, not startup input: called before every request and status, it makes the Accounts match the
       * files. `accounts` and `secrets` are shared with the pool, balance checks and broker, so they change in place.
       * Secrets only grow: an Attempt on a removed key may still be in flight and its reply must stay redacted.
       */
      const refreshKeys = () => {
        const current = statKeys();
        if (!current || current.signature === seen?.signature || isFresh(current.changedAt)) return;
        let next;
        try { next = keyFileAccounts(keyFolder, fromConfig); } catch { return; } // unreadable: keep the last Accounts
        seen = current;
        const before = new Map(accounts.map((a) => [a.id, JSON.stringify(a)]));
        accounts.splice(0, accounts.length, ...fromConfig, ...next.fromKeyFiles);
        for (const secret of secretsOf({ ...config, accounts })) if (!secrets.includes(secret)) secrets.push(secret);
        const added = accounts.filter((a) => !before.has(a.id));
        const removed = [...before.keys()].filter((id) => !accounts.some((a) => a.id === id));
        keyWarnings = [...next.notes, ...keyFolder.saveIndex(next.fromKeyFiles)];
        for (const note of keyWarnings) log(note);
        log(`key files changed: ${accounts.length} Accounts (added ${added.map((a) => a.id).join(', ') || 'none'}; removed ${removed.join(', ') || 'none'})`);
        // Also a known key whose line changed, e.g. a service key was added.
        for (const account of accounts) if (before.get(account.id) !== JSON.stringify(account)) syncBalances(account.id);
        checkNewKeys();
      };
      return { pool, broker, balanceChecks, notes, refreshKeys, keyWarnings: () => [...keyWarnings] };
    } catch (err) {
      // Only the Gateway holds resolved credentials; callers cannot redact them after a startup failure.
      if (err instanceof Error) {
        err.message = redact(err.message, secrets);
        err.stack = redact(err.stack, secrets);
      }
      throw err;
    }
  }

  /** Run a broker-control task once the Gateway serves; refuse it before that, and once it stops. */
  function admitted(task) {
    if (!serving) return Promise.reject(gate.open ? new Error('Gateway has not acquired the Port') : shuttingDown());
    return gate.run(task);
  }

  // The in-process adapter of broker control (the interface is in control.mjs). health() never rejects: a stopping
  // Gateway is reported the way the HTTP adapter sees a draining Port owner.
  const control = Object.freeze({
    mode: 'in-process',
    async health() {
      if (!serving || !server.listening) return { state: 'down' };
      return { state: 'running', version: VERSION, control: gate.open ? 'ready' : 'unavailable' };
    },
    status: () => admitted(() => {
      serving.refreshKeys();
      return { ...serving.pool.snapshot(), keyWarnings: serving.keyWarnings(), background };
    }),
    enable: (id) => admitted(() => serving.pool.enable(id)),
    disable: (id) => admitted(() => serving.pool.disable(id)),
    setSpent: (id, allocationId, amount) => admitted(() => serving.pool.setSpent(id, allocationId, amount)),
    reconcile: (id) => admitted(() => serving.balanceChecks.run(id))
  });

  async function proxy(req, res, route) {
    const body = await readBody(req);
    // The body can finish arriving after stop() began: start no new Attempt then.
    if (!gate.open) return reply(res, 503, { error: SHUTTING_DOWN });
    // Stop spending upstream credits once the client has gone away.
    const clientGone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) clientGone.abort(); });
    serving.refreshKeys();
    const result = await serving.broker.execute(route, body, { headers: req.headers, signal: clientGone.signal });
    if (result.status !== CLIENT_CLOSED) reply(res, result.status, result.body);
  }

  async function handle(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      // Disallow query strings: no need to forward any untrusted host / URL fields.
      if (url.search) return reply(res, 400, { error: 'Query parameters are not supported' });
      if (url.pathname === '/health' && req.method === 'GET') return replyHealth(res);
      if (!isAuthorized(req, config.gateway.token)) return reply(res, 401, { error: unauthorizedHint(req) });
      if (url.pathname === '/status' && req.method === 'GET') return reply(res, 200, await control.status());
      if (url.pathname.startsWith('/admin/') && req.method === 'POST') {
        const body = await readBody(req);
        try { return reply(res, 200, await serveAdmin(control, url.pathname.slice('/admin/'.length), body)); }
        catch (err) { return reply(res, err instanceof StateNotSaved ? 503 : err.statusCode || 400, { error: err.message }); }
      }
      const route = ROUTES[url.pathname];
      if (!route || req.method !== 'POST') return reply(res, 404, { error: 'Not found' });
      await proxy(req, res, route);
    } catch (err) {
      const code = err.statusCode || 500;
      // Never include upstream response bodies, key strings or raw exception traces.
      reply(res, code, { error: code === 500 ? 'Gateway internal error; inspect local logs' : err.message });
      if (code === 500) log(`internal error: ${err?.name ?? 'Error'}`);
    }
  }

  const server = createServer((req, res) => {
    if (!gate.open) {
      // A stopping Gateway still identifies the Port owner, but accepts no more work.
      if (req.method === 'GET' && req.url === '/health') return replyHealth(res);
      return reply(res, 503, { error: SHUTTING_DOWN });
    }
    lastRequestAt = Date.now();
    // Admit before any asynchronous step: stop() waits for this request even if its socket closes. The gate is open
    // in this tick, so a rejection here can only be handle() itself failing.
    gate.run(() => handle(req, res)).catch((err) => {
      log(`internal error: ${err?.name ?? 'Error'}`);
      reply(res, 500, { error: 'Gateway internal error; inspect local logs' });
    });
  });
  // Never keep idle sockets open forever.
  server.requestTimeout = 60000;
  server.headersTimeout = 65000;

  function bind(port, host, handle) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(handle ?? { port, host }, () => {
        server.off('error', reject);
        // From now on a server error (e.g. EMFILE on accept) is logged; with no listener it would crash the process.
        server.on('error', (err) => log(`Gateway server error: ${err?.code ?? err?.name ?? 'Error'}`));
        resolve();
      });
    });
  }

  function release() {
    if (!server.listening) return Promise.resolve();
    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }

  /**
   * Bind the Port (or listen on `handle`, an inherited socket already bound to it), read key files and resolve all Account credentials, load the Account pool, and serve. Resolves with
   * the bound { port, url, notes }. Rejects with the Port released when the Port is taken,
   * credentials cannot resolve or validate,
   * the Account pool cannot load or save, or stop() began. Account pool state is never written on failure.
   * A Gateway serves once: a second call returns the first call's promise (its options are ignored).
   */
  function start({ port = config.gateway.port, host = config.gateway.host, handle = null, unref = false } = {}) {
    if (!gate.open) return Promise.reject(shuttingDown());
    starting ??= (async () => {
      await keysSettled();
      if (!gate.open) throw shuttingDown();
      // An inherited socket already owns the Port, so accept nothing before everything loaded: a failure then costs no
      // request. Otherwise binding comes first, since only the Port owner may load and save the Account pool.
      if (handle) serving = assemble();
      await bind(port, host, handle);
      try {
        if (!gate.open) throw shuttingDown();
        serving ??= assemble();
      } catch (err) {
        await release();
        throw err;
      }
      if (config.reconcileIntervalMs) {
        // Provider balances are the Account credit (ADR 0002): sync now, then on a timer and when Accounts run out.
        syncBalances = (accountId) => {
          gate.run(() => (accountId ? serving.balanceChecks.soon(accountId) : serving.balanceChecks.run())).catch(() => {});
        };
        const checking = new Set();
        checkNewKeys = () => {
          for (const account of serving.pool.unproven()) {
            if (checking.has(account.id)) continue;
            checking.add(account.id);
            gate.run(async () => {
              const result = await checkKey(account, { fetchImpl: reconcileFetch, signal: cancelChecks.signal });
              if (!result) { // proves nothing about the key: ask again later
                setTimeout(() => { checking.delete(account.id); if (gate.open) checkNewKeys(); }, KEY_CHECK_RETRY_MS).unref();
                return;
              }
              if (result.effect) log(`${account.id}: the Provider rejects this key (${result.tag ?? result.status})`);
              serving.pool.recordKeyCheck(account.id, result);
            }).catch(() => {}); // the key may be gone from its file by now
          }
        };
        syncBalances();
        checkNewKeys();
        timer = setInterval(() => syncBalances(), config.reconcileIntervalMs);
        timer.unref();
      }
      if (unref) server.unref();
      const bound = { host, port: server.address().port };
      return { port: bound.port, url: baseUrl({ gateway: bound }), notes: serving.notes };
    })();
    return starting;
  }

  /**
   * Stop for good, in this order: refuse new work, cancel balance syncs, let in-flight work settle
   * (Brokered requests must end their Reservations), release the Port. Calling it again returns the same promise.
   */
  function stop() {
    stopping ??= (async () => {
      const settled = gate.close();
      cancelChecks.abort();
      clearInterval(timer);
      await starting?.catch(() => {}); // a start in progress sees the closed gate and releases the Port itself
      await settled;
      await release();
    })();
    return stopping;
  }

  /** See createGateway. net.Server's close, unlike http.Server's, leaves accepted connections alone. */
  async function handOff() {
    let timeout;
    const served = new Promise((resolve) => { NetServer.prototype.close.call(server, resolve); });
    const patience = new Promise((resolve) => { timeout = setTimeout(resolve, HAND_OFF_PATIENCE_MS); });
    await Promise.race([served, patience]);
    clearTimeout(timeout);
    await stop(); // still waits for every admitted request
    return { flushed: served };
  }

  return {
    start, stop, handOff, control,
    // Undocumented, but the only way to give another process this socket without that process accepting at once.
    get handle() { return server._handle; },
    activity: () => ({ inFlight: gate.size, lastRequestAt })
  };
}
