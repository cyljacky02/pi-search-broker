// pi extension: makes sure the search broker's background Gateway runs and points pi-web-access at it.
// Lifecycle follows docs/extensions.md "Long-lived resources and shutdown": nothing starts in the factory;
// the gateway is acquired on session_start and released on session_shutdown (ref-counted per process).
// The host decides this process's role; the extension only shows what it decided (see host.mjs for the view).
import { getHost as processHost } from '../src/host.mjs';
import { statusLine, offlineLine, outages, outageText } from '../src/format.mjs';
import { formatChecks } from '../src/doctor.mjs';
import { COMMAND_NAMES, TAKES_ACCOUNT, usage, parseCommand, runCommand } from '../src/commands.mjs';

const STATUS_KEY = 'search-broker';
// pi-web-access tools that can hit Exa/Tavily.
const SEARCH_TOOLS = new Set(['web_search', 'fetch_content', 'source_check']);
const PREFIX = '/broker';
const USAGE = usage(PREFIX);
/** Idle sessions look at the broker this often, so an outage reaches them too; the first look catches new key checks. */
const FIRST_LOOK_MS = 3000;
const LOOK_MS = 60000;
// How /broker status names where the numbers came from, by this process's role.
const STATUS_LABEL = Object.freeze({ owner: 'owner', client: 'client', offline: 'offline, from the state file' });

/** Build the extension. `getHost` returns the process's broker host (tests pass their own). */
export function createExtension({ getHost = processHost } = {}) {
  return function piSearchBroker(pi) {
    let sessionHoldsHost = false;
    let accountIds = [];
    let looking = null; // timer for the next look
    let announced = new Set(); // problems this session was already told about and that still exist

    async function refreshFooter(ctx, view) {
      if (!sessionHoldsHost || !ctx?.hasUI) return;
      let snapshot = null;
      try {
        snapshot = await view.control.status();
        accountIds = snapshot.accounts.map((a) => a.id); // for /broker completions, offline too
      } catch { /* no status to show */ }
      if (snapshot && view.role !== 'offline') announce(ctx, snapshot, view);
      const text = view?.role === 'offline' ? offlineLine(view.issue?.reason)
        : snapshot ? statusLine(snapshot, { mode: view.control.mode })
          : view?.role === 'unconfigured' ? 'search: broker not configured' : 'search: broker offline';
      ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme?.fg ? ctx.ui.theme.fg('dim', text) : text);
    }

    /** Tell this session about each problem once; one that went away and came back is news again. */
    function announce(ctx, snapshot, view) {
      const problems = [
        ...outages(snapshot).map((o) => ({ id: `down:${o.provider}`, text: outageText(o), level: 'error' })),
        ...(snapshot.keyWarnings ?? []).map((w) => ({ id: `Search broker: ${w}`, text: `Search broker: ${w}`, level: 'warning' }))
      ];
      if (snapshot.background === undefined && view.role === 'client') {
        problems.push({ id: 'old-owner', level: 'warning', text: 'Search broker: an older pi session is running the broker, so updates and new keys wait for it. Run "node src/cli.mjs daemon" in the broker\'s folder, then exit that session (see README, Upgrading).' });
      }
      if (!snapshot.accounts.length) {
        problems.push({ id: 'no-keys', level: 'warning', text: 'Search broker: no API keys yet. Put them in keys/exa.txt or keys/tavily.txt, one per line; they are used as soon as you save.' });
      }
      for (const p of problems) if (!announced.has(p.id)) ctx.ui.notify(p.text, p.level);
      announced = new Set(problems.map((p) => p.id));
    }

    function say(ctx, message, type = 'info') {
      if (ctx?.hasUI) ctx.ui.notify(message, type);
      else console.log(message);
    }

    pi.on('session_start', async (_event, ctx) => {
      const host = getHost();
      let view;
      if (sessionHoldsHost) view = await host.ensure();
      else { sessionHoldsHost = true; view = await host.acquire(); }
      // Startup notes go to the UI only: in print mode they would end up in pi's output.
      if (ctx?.hasUI) {
        for (const note of host.takeNotes()) { ctx.ui.notify(note, 'warning'); announced.add(note); }
        if (view.issue) ctx.ui.notify(view.issue.message, view.issue.level);
      }
      await refreshFooter(ctx, view);
      const look = (ms) => {
        clearTimeout(looking);
        looking = setTimeout(async () => {
          try { await refreshFooter(ctx, await getHost().ensure()); } catch { /* the next look may work */ }
          if (sessionHoldsHost) look(LOOK_MS);
        }, ms);
        looking.unref();
      };
      if (ctx?.hasUI && sessionHoldsHost) look(FIRST_LOOK_MS);
    });

    // If nobody serves any more, the next search starts the background Gateway again (or serves from this process).
    pi.on('tool_call', async (event) => {
      if (sessionHoldsHost && SEARCH_TOOLS.has(event.toolName)) await getHost().ensure().catch(() => {});
    });

    pi.on('tool_execution_end', async (event, ctx) => {
      if (sessionHoldsHost && SEARCH_TOOLS.has(event.toolName)) await refreshFooter(ctx, getHost().view);
    });

    pi.on('session_shutdown', async (_event, ctx) => {
      if (!sessionHoldsHost) return;
      sessionHoldsHost = false;
      clearTimeout(looking);
      try { ctx?.ui?.setStatus(STATUS_KEY, undefined); } catch { /* UI may be gone */ }
      await getHost().release();
    });

    pi.registerCommand('broker', {
      description: 'Search broker (Exa/Tavily account pools): status, enable/disable, set-spent, reconcile, doctor',
      getArgumentCompletions: (prefix) => {
        const [action, account, ...rest] = prefix.trimStart().split(/\s+/);
        if (rest.length > 0) return null;
        if (account === undefined) {
          const items = COMMAND_NAMES.filter((s) => s.startsWith(action ?? '')).map((s) => ({ value: `${s} `, label: s }));
          return items.length ? items : null;
        }
        if (!TAKES_ACCOUNT.has(action)) return null;
        const items = accountIds.filter((id) => id.startsWith(account)).map((id) => ({ value: `${action} ${id} `, label: id }));
        return items.length ? items : null;
      },
      handler: async (args, ctx) => {
        const words = args.trim().split(/\s+/).filter(Boolean);
        const command = parseCommand(words.length ? words : ['status'], { prefix: PREFIX });
        if (!command) return say(ctx, USAGE, 'warning');
        if (command.error) return say(ctx, command.error, 'warning');
        const host = getHost();
        try {
          if (command.name === 'doctor') {
            say(ctx, formatChecks(await host.doctor()));
          } else {
            const view = await host.ensure();
            if (!view.control) throw new Error(view.issue?.message ?? 'Broker is not configured');
            say(ctx, await runCommand(view.control, command, { url: view.url, label: STATUS_LABEL[view.role] }));
          }
        } catch (err) {
          say(ctx, `Broker: ${err.message}`, 'error');
        }
        await refreshFooter(ctx, host.view);
      }
    });
  };
}

export default createExtension();
