// The Gateway's own background process, so no pi session has to host it (docs/adr/0003-gateway-runs-in-its-own-process.md).
//
//   startDaemon()  any process: start one detached and resolve once it serves
//   (run directly) the process itself: serve, and follow edits to its own code and to config.json
//
// Node never reloads imported modules, so new code needs a new process. The running one starts a successor that inherits
// the listening socket. The successor loads everything first; only then does the old one stop accepting, finish what it
// accepted and save its state. Connections made meanwhile wait in the socket's queue. If the successor fails at any
// point, the old process serves again.
// Only node: modules are imported statically: the code fingerprint must be taken before the broker's modules load.
import { closeSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const SOURCE_DIR = dirname(SELF);
const INHERITED_FD = 3;
const START_TIMEOUT_MS = 10000;
const CHECK_MS = 5000;
/** A successor waits for a moment without requests, but not for longer than this. */
const MAX_DEFER_MS = 10 * 60 * 1000;
/** With no request for this long, or with its code uninstalled for a minute, the process exits. */
const IDLE_EXIT_MS = 24 * 60 * 60 * 1000;
const CODE_GONE_MS = 60 * 1000;
const WAIT_RETRY_MS = 10;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export const logPathOf = (configPath) => join(dirname(configPath), 'broker.log');

function openLog(configPath) {
  const path = logPathOf(configPath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try { if (statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.1`); } catch { /* no log yet */ }
  return openSync(path, 'a', 0o600);
}

/** The Node binary to run: this process's own, unless pi is a compiled binary (then `node` from PATH). */
const nodeBinary = () => (/^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : 'node');

function launch({ configPath, env = process.env, node = nodeBinary(), checkMs, extraArgs = [], inherit = null }) {
  const log = openLog(configPath);
  try {
    const args = [SELF, '--config', configPath, ...(checkMs ? ['--check-ms', String(checkMs)] : []), ...extraArgs];
    return spawn(node, args, { detached: true, cwd: dirname(configPath), env, stdio: ['ignore', log, log, inherit ?? 'ignore', 'ipc'] });
  } finally {
    closeSync(log);
  }
}

/** The next message from `child`; rejects with a coded error when it reports a failure, exits, or takes too long. */
function messageFrom(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => {
      clearTimeout(timer);
      child.off('message', onMessage); child.off('error', onError); child.off('exit', onExit);
      settle(value);
    };
    const fail = (message, code) => finish(reject, Object.assign(new Error(message), { code }));
    const onMessage = (m) => (m.state === 'failed' ? fail(m.message, m.code) : finish(resolve, m));
    const onError = (err) => fail(`it could not be started (${err.code ?? err.name})`, 'EDAEMON');
    const onExit = (code, signal) => fail(`it exited early (${signal ?? code}); see broker.log`, 'EDAEMON');
    const timer = timeoutMs ? setTimeout(() => fail('it did not answer in time; see broker.log', 'EDAEMON'), timeoutMs) : null;
    child.on('message', onMessage); child.on('error', onError); child.on('exit', onExit);
  });
}

/**
 * Start the background Gateway and resolve with { pid, notes } once it serves. Rejects with a key-free message and a
 * code: EADDRINUSE (someone already owns the Port), EDAEMON (the process could not run), or the Gateway's start error.
 * @param wait     keep trying until the current Port owner releases the Port, instead of failing with EADDRINUSE
 * @param node     Node binary (tests)
 * @param checkMs  how often it looks for edits (tests)
 */
export async function startDaemon({ configPath, env, wait = false, node, checkMs } = {}) {
  const child = launch({ configPath, env, node, checkMs, extraArgs: wait ? ['--wait'] : [] });
  try {
    const { notes } = await messageFrom(child, wait ? 0 : START_TIMEOUT_MS);
    return { pid: child.pid, notes };
  } catch (err) {
    child.kill();
    throw err;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

/** A fingerprint of the broker's code and config.json; null while the code cannot be read (an update, or uninstalled). */
function fingerprint(configPath) {
  const stamp = (path) => { const s = statSync(path); return `${path}:${s.ino}:${s.size}:${s.mtimeMs}`; };
  let code;
  try {
    code = readdirSync(SOURCE_DIR, { recursive: true }).filter((f) => String(f).endsWith('.mjs')).sort().map((f) => stamp(join(SOURCE_DIR, String(f))));
  } catch { return null; }
  let config = 'no config';
  try { config = stamp(configPath); } catch { /* deleted or being replaced; the running config stays */ }
  return [...code, config].join('|');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(argv) {
  const option = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
  const configPath = option('--config');
  const checkMs = Number(option('--check-ms') ?? CHECK_MS);
  const inherited = option('--inherit'); // "host:port" of the socket on INHERITED_FD
  const wait = argv.includes('--wait');
  const log = (line) => console.log(`${new Date().toISOString()} [${process.pid}] ${line}`);
  // The starter may be gone, or stop listening, at any time.
  const tell = (message) => new Promise((resolve) => { if (process.connected) process.send(message, () => resolve()); else resolve(); });
  process.on('error', () => {});

  let current = fingerprint(configPath);
  const [{ createGateway }, { loadConfig, defaultStatePath, VERSION }, { fileStore }, { keyFolderAt }] = await Promise.all([
    import('./gateway.mjs'), import('./config.mjs'), import('./pool/store.mjs'), import('./keys.mjs')
  ]);
  const config = loadConfig(configPath);
  const address = `${config.gateway.host}:${config.gateway.port}`;
  const build = () => createGateway(config, {
    store: fileStore(defaultStatePath(configPath)), keyFolder: keyFolderAt(configPath), logger: log, background: true
  });

  let gateway;
  async function serve(options) {
    for (;;) {
      gateway = build();
      try { return await gateway.start(options); }
      catch (err) {
        if (!wait || err.code !== 'EADDRINUSE') throw err;
        await sleep(WAIT_RETRY_MS);
      }
    }
  }

  if (inherited) {
    const go = new Promise((resolve, reject) => {
      process.once('message', resolve);
      process.once('disconnect', () => reject(new Error('the previous process went away')));
    });
    await tell({ state: 'ready' });
    await go;
    if (inherited !== address) closeSync(INHERITED_FD);
  }
  const { notes } = await serve(inherited === address ? { fd: INHERITED_FD } : {});
  for (const note of notes) log(note);
  log(`serving on ${address} (version ${VERSION})`);
  await tell({ state: 'serving', notes });
  if (process.connected) process.disconnect();

  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stopping = true;
      log(`${signal}: finishing in-flight requests`);
      gateway.stop().finally(() => process.exit(0));
    });
  }

  /** Replace this process with one that runs the code and config on disk. Resolves only if that failed. */
  async function succeed() {
    log('code or config changed: starting a successor');
    let successor;
    let handedOff = false;
    try {
      successor = launch({ configPath, checkMs, extraArgs: ['--inherit', address], inherit: gateway.fd });
      await messageFrom(successor, START_TIMEOUT_MS);
      if (stopping) { successor.kill(); return; }
      handedOff = true;
      await gateway.handOff();
      const serving = messageFrom(successor, START_TIMEOUT_MS);
      successor.send({ state: 'go' });
      await serving;
      log(`replaced by ${successor.pid}`);
      process.exit(0);
    } catch (err) {
      log(`the successor failed: ${err.message}; this process keeps serving`);
      if (successor?.pid && successor.exitCode === null && successor.signalCode === null) {
        const gone = new Promise((resolve) => { successor.once('exit', resolve); });
        successor.kill('SIGKILL');
        await gone;
      }
      if (handedOff && !stopping) await serve();
    }
  }

  let changed = null; // the edit waiting to be applied: { print, since }
  let codeGoneAt = 0;
  for (;;) {
    await sleep(checkMs);
    if (stopping) return;
    const { inFlight, lastRequestAt } = gateway.activity();
    const print = fingerprint(configPath);
    if (print === null) {
      codeGoneAt ||= Date.now();
      if (Date.now() - codeGoneAt < CODE_GONE_MS) continue;
      log('the broker code is gone: exiting');
      await gateway.stop();
      process.exit(0);
    }
    codeGoneAt = 0;
    if (!inFlight && Date.now() - lastRequestAt > IDLE_EXIT_MS) {
      log('no requests for a day: exiting');
      await gateway.stop();
      process.exit(0);
    }
    if (print === current) { changed = null; continue; }
    // Two equal looks in a row: an update that is still writing files is left alone.
    if (changed?.print !== print) { changed = { print, since: changed?.since ?? Date.now() }; continue; }
    if (inFlight && Date.now() - changed.since < MAX_DEFER_MS) continue;
    current = print; // a failed update is not tried again until something changes
    changed = null;
    await succeed();
  }
}

/** Node resolves symlinks in import.meta.url but not in argv. */
const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(SELF); } catch { return false; } };
if (isMain()) {
  run(process.argv.slice(2)).catch((err) => {
    // Gateway start errors are already redacted; config errors never contain values.
    const failed = { state: 'failed', code: err.code, message: err.message };
    console.error(`${new Date().toISOString()} [${process.pid}] could not serve: ${err.message}`);
    if (process.connected) process.send(failed, () => process.exit(1));
    else process.exit(1);
  });
}
