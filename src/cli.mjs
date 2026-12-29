#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { defaultConfigPath, loadConfig, writeFirstConfig, defaultStatePath, webSearchFragment, secretsOf, PROVIDER_NAMES } from './config.mjs';
import { createGateway } from './gateway.mjs';
import { fileStore } from './pool/store.mjs';
import { baseUrl, connectControl } from './control.mjs';
import { startDaemon } from './daemon.mjs';
import { runDoctor, formatChecks } from './doctor.mjs';
import { usage, parseCommand, runCommand } from './commands.mjs';
import { redact, PROVIDERS } from './providers.mjs';
import { keyFolderAt, keyIndexPathOf, writeKeyFileTemplates } from './keys.mjs';

const PREFIX = 'node src/cli.mjs';
// How `status` names where the numbers came from, by control mode.
const STATUS_LABEL = Object.freeze({ 'in-process': 'live', http: 'live', offline: 'offline, from the state file' });
const CLI_ONLY = [
  { name: 'init', args: '', help: 'create a private config and key files (never overwrites)' },
  { name: 'daemon', args: '', help: 'run the gateway in the background; waits for the port if another pi process has it' },
  { name: 'serve', args: '', help: 'run the gateway in the foreground (standalone mode)' },
  { name: 'fragment', args: '', help: 'print the web-search.json settings for standalone use' }
];
const HELP = `Pi Search Broker (Node 20.3+, no dependencies)
${usage(PREFIX, CLI_ONLY)}

Every command accepts --config /path/to/config.json. The default is $PI_SEARCH_BROKER_CONFIG or
~/.pi/agent/pi-search-broker/config.json (inside $PI_CODING_AGENT_DIR when set). API keys go in the keys folder
next to it (keys/exa.txt, keys/tavily.txt).
enable/disable/set-spent/reconcile need a running gateway.
Never paste real provider API keys into shell commands or logs.`;

/** What offline status reads: Account pool state and the key-free key index, both next to the config. */
const savedStatePaths = (configPath) => ({ statePath: defaultStatePath(configPath), indexPath: keyIndexPathOf(configPath) });

/** Split argv into the --config path and the positional words. */
function parseArgs(argv, env) {
  const words = [];
  let configPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') configPath = argv[++i];
    else words.push(argv[i]);
  }
  return { words, configPath: configPath ?? defaultConfigPath(env) };
}

/**
 * Run one CLI invocation. Returns the exit code (serve keeps the process alive and returns 0).
 * @param connect  (options) => broker control; tests pass one that returns an in-process control
 * @param signals  where serve listens for SIGINT / SIGTERM (default: process; tests pass an EventEmitter)
 */
export async function main(argv, {
  out = console.log, err = console.error, env = process.env, fetchImpl = fetch, connect = connectControl, signals = process, daemon = startDaemon
} = {}) {
  const { words, configPath } = parseArgs(argv, env);
  const [cmd = 'help'] = words;
  let secrets = [];
  try {
    if (cmd === 'help' || cmd === '--help' || cmd === '-h') { out(HELP); return 0; }
    if (cmd === 'init') {
      const result = writeFirstConfig(configPath);
      const keys = writeKeyFileTemplates(configPath);
      out(`Created private config: ${result.configPath}`);
      out(`Created Pi web-search fragment: ${result.fragmentPath}`);
      out(`Put your API keys in ${keys} (exa.txt, tavily.txt), one per line.`);
      out('Then install the pi extension (recommended) or run "npm start" and merge the fragment (see README).');
      return 0;
    }
    const command = parseCommand(words, { prefix: PREFIX });
    if (!command && !['daemon', 'serve', 'fragment'].includes(cmd)) { out(HELP); return 0; }
    if (command?.error) { err(command.error); return 1; }

    if (cmd === 'doctor') {
      let config;
      let configError;
      try { config = loadConfig(configPath); secrets = secretsOf(config); } catch (e) { configError = e.message; }
      const control = config ? await connect({ config, ...savedStatePaths(configPath), fetchImpl }) : null;
      const checks = await runDoctor({ config, configError, control, env });
      out(formatChecks(checks));
      return checks.some((c) => c.level === 'error') ? 1 : 0;
    }

    const config = loadConfig(configPath);
    secrets = secretsOf(config);
    if (cmd === 'fragment') { out(JSON.stringify(webSearchFragment(config.gateway), null, 2)); return 0; }
    if (cmd === 'daemon') {
      const running = await (await connect({ config, ...savedStatePaths(configPath), fetchImpl })).status().catch(() => null);
      if (running?.background) { out('The background gateway is already running. It follows edits by itself.'); return 0; }
      out(`Starting the background gateway. If a pi session has port ${config.gateway.port}, this waits until that session exits.`);
      const { pid, notes } = await daemon({ configPath, env, wait: true });
      for (const note of notes) out(note);
      out(`Background gateway serving on ${baseUrl(config)} (pid ${pid})`);
      return 0;
    }
    if (cmd === 'serve') {
      const gateway = createGateway(config, {
        store: fileStore(defaultStatePath(configPath)), fetchImpl, reconcileFetch: fetchImpl, secretOptions: { env },
        keyFolder: keyFolderAt(configPath), logger: (line) => out(`${new Date().toISOString()} ${line}`)
      });
      let notes;
      try {
        ({ notes } = await gateway.start());
      } catch (e) {
        err(e.code === 'EADDRINUSE' ? `Port ${config.gateway.port} is already in use (is the broker already running in pi?)` : `Gateway could not start: ${redact(e.message, secrets)}`);
        return 1;
      }
      for (const note of notes) out(note);
      out(`Gateway listening on ${config.gateway.host}:${config.gateway.port} (loopback only)`);
      const { accounts } = await gateway.control.status();
      for (const provider of PROVIDER_NAMES) out(`${PROVIDERS[provider].label} accounts: ${accounts.filter((a) => a.provider === provider).length}`);
      // Ctrl+C / SIGTERM: let in-flight searches end their Reservations (so their spend is saved), then release the
      // Port. The listeners go at the first signal, so a second one gets Node's default handling and exits at once.
      const onSignal = (signal) => {
        signals.off('SIGINT', onSignal);
        signals.off('SIGTERM', onSignal);
        out(`${signal}: finishing in-flight requests before exit (repeat to exit at once)`);
        gateway.stop().then(() => out('Gateway stopped'), (e) => { err(`Gateway shutdown failed: ${redact(e.message, secrets)}`); process.exitCode = 1; });
      };
      signals.on('SIGINT', onSignal);
      signals.on('SIGTERM', onSignal);
      return 0;
    }
    const control = await connect({ config, ...savedStatePaths(configPath), fetchImpl });
    out(await runCommand(control, command, { url: baseUrl(config), label: STATUS_LABEL[control.mode] }));
    return 0;
  } catch (e) {
    // Config values (including API keys) are never printed here.
    err(`Error: ${redact(e.message, secrets)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
