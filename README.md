# Pi Search Broker — Exa + Tavily Multi-Account Key Pool for pi-web-access

A **local** Exa / Tavily API gateway for [pi-web-access](https://github.com/nicobailon/pi-web-access), plus a pi extension that runs it for you.
It manages the **independent quotas of separate accounts**, without modifying pi-web-access source code.

> Implementation status: zero npm dependencies, Node 20.3+. Covered by an automated test suite against mocked upstreams, and smoke-tested inside a real pi `AgentSession`.
> **It has not yet been integration-tested against the live Exa / Tavily services with real API keys.** Start with a small number of accounts.

The design decisions below are backed by the research notes in [`docs/research/`](docs/research/): [Tavily](docs/research/tavily.md), [Exa](docs/research/exa.md), [pi-web-access wire contract](docs/research/pi-web-access.md), [pi extensions](docs/research/pi-extensions.md).

## Features

- **Key pools for Exa and Tavily.** Within a single request the broker picks the best account, and on account-level failures moves to the next one. pi-web-access sees one ordinary provider.
- **Error handling that follows each provider's documented semantics:**

  | Upstream reply | Broker action |
  |---|---|
  | 401 | Disable the account (`auth`) and try the next one |
  | Exa 402 `NO_MORE_CREDITS` / budget tags; Tavily 432 / 433 | Mark the account `quota` until its next reset or promo change; try the next one |
  | Exa 402 `X402_PAYMENT_REQUIRED` | Treated as a credential problem (`auth`) |
  | Exa 403 `TEAM_BLOCKED` | Disable the account (`blocked`); try the next one |
  | Exa 403 `FEATURE_DISABLED` | Try exactly one other account; disable nobody |
  | **Exa 403 `PROHIBITED_CONTENT` / `CONTENT_FILTER_ERROR`** | **Returned to the client once. Never retried on another account**: Exa counts each retry as a warning against that team |
  | Tavily 403 on `/search` | 10-minute cooldown (undocumented status, so no permanent disable) |
  | 429 | Cool down using `Retry-After` (default 30 s, max 120 s); try the next account. An Exa network-scoped 429 is returned as-is |
  | Tavily 434 (flex capacity) | Try another account without penalty |
  | Exa 503 `SERVICE_OVERLOADED` (not billed) | Back off (250 ms, 500 ms) and retry, **without** cooling the account down |
  | Other 5xx | 10-second cooldown on that account; try the next one |
  | Connection failure proven to precede delivery | 10-second cooldown on that account; try the next one |
  | Ambiguous connection failure | Counted as *possibly billed* at the estimate; never retried on another account |
  | Attempt timeout | Counted as *possibly billed*; **not** retried on another account (that could bill twice). Returns 504 so pi falls back to the other provider |
  | Other 4xx (400, 404, 422…) | Returned to the client with the provider's own message (keys redacted) |

- **No billing surprises:**
  - `stream: true` is rejected up front, because a stream can't be metered and would be retried on every account.
  - The per-attempt timeout is 30 s on every route.
  - A timed-out attempt or an ambiguous connection failure is counted as *possibly billed* and never retried on another account. pi-web-access may still fall back to a different provider on 503/504, which can also bill the search.
  - A 2xx with an unparseable body is never retried on another account.
  - If pi aborts the call, the upstream request is aborted too, including while its reply is being read.
  - If account state cannot be saved, the broker keeps the live accounting and attempt record, reports the failure, and pauses new attempts until it can save the current state. A save failure after an attempt that was billed or possibly billed returns 409 with “Request aborted” so pi-web-access 0.47's sequential search routing does not automatically try another provider; inspect the provider balance before retrying. After an attempt the provider refused, or one that never reached it, nothing was billed, so the broker returns 503 and pi may fall back. Exa content extraction may show only “Aborted”; check `/broker status` for the storage warning. This cannot prevent retries by other clients or concurrent multi-provider requests, and should be re-checked after pi-web-access upgrades.
- **Exact accounting where the provider allows it:**
  - Exa uses `costDollars.total`.
  - Tavily uses `usage.credits`; the broker adds `include_usage: true` upstream and removes `usage` from the reply unless you asked for it.
  - Otherwise it reserves a conservative estimate from the current rate cards. Exa: contents are included on `/search` up to 10 results, and all current search types are covered. Tavily: basic, fast and ultra-fast cost 1 credit; advanced and `auto_parameters` cost 2.
- **Balances are observed, not configured** ([ADR 0002](docs/adr/0002-provider-balances-are-the-source-of-truth.md)):
  - **Tavily:** `GET /usage` works with any key, so every Tavily key's real balance is synced: when the Gateway starts, every hour (`reconcileIntervalMs`), right after Tavily says a key is out of credit, and on `/broker reconcile`. At most one check per key a minute (Tavily allows 10 per 10 minutes).
  - **Exa:** a normal key cannot read its balance. Such a key is used until Exa answers 402 (not billed); then it is parked until the 1st of next month (UTC), when free credit resets, and the request moves to the next key. With the team's service key (`admin=` in a key file, or `adminKey` in `config.json`), Exa's `GET /credits` gives the exact balance and each promo grant's expiry date.
  - The Provider-reported balance minus local spend since that report is the key's credit. Until the first report, and for keys that cannot be synced, configured Allocations are the estimate.
- **Spending order:** credit that will expire goes first (soonest expiry first), then keys with the most known credit, then unknown-balance keys, least recently used first. A promo key that runs out keeps working on its free credit; a key that is fully out is parked until it has credit again.
- **Safety:**
  - Listens on loopback only, and every request needs the local token.
  - Upstream origins are fixed.
  - Keys never appear in the state file (`pool-state.json`), `/status`, logs, error bodies, pi notifications or the footer.
  - A Tavily body `api_key` is stripped so the local token never leaves the machine.
  - Keys live in private key files, or come from `$ENV` / `!command` sources in `config.json` so they never have to touch disk.
- **Debuggability:** per-account last request id (Exa `requestId`, Tavily `request_id`), the last error tag, and the most recent 50 attempts in `/status`.

## Quick start (recommended: pi extension)

1. Install the extension into pi (Node 20.3+, no `npm install`). It is a pi package: the `pi.extensions` field in `package.json` points at `extension/index.js`.

   ```bash
   pi install /absolute/path/to/pi-search-broker
   ```

2. Start pi. On its first start the extension sets everything up, and never overwrites a file:
   - `~/.pi/agent/pi-search-broker/config.json` (mode 0600), holding a random Gateway token and no Accounts
   - `~/.pi/agent/pi-search-broker/keys/exa.txt` and `keys/tavily.txt`, which contain only instructions
   - in `~/.pi/agent/web-search.json`, `"exaApiKey"` / `"tavilyApiKey"` set to `"$PI_SEARCH_BROKER_TOKEN"` if they are missing or empty. Values that are already set are never changed; if they would bypass the broker, you get a warning with the fix.

   The broker's folder lives in pi's agent dir, next to `web-search.json`: `~/.pi/agent`, or `$PI_CODING_AGENT_DIR` when you set that for pi. Set `PI_SEARCH_BROKER_CONFIG` to use another config path. The `keys` folder always sits next to the config.

3. Put your API keys in the key files, one per line, and save. The footer shows the remaining credit, for example `search: exa $41.20 (2/3) · tavily 1,840cr (2/2)`.

### Key files

A **key file** is a plain text file in the `keys` folder. Each line holds one API key, and each key is one Account. The key file is the only source of its Accounts: save it and the next search in any pi session uses it, with no `/reload`. The decision record is [docs/adr/0001-key-files-own-their-accounts.md](docs/adr/0001-key-files-own-their-accounts.md).

```text
~/.pi/agent/pi-search-broker/keys/
├── tavily.txt        # Tavily keys: balances are synced from Tavily
├── exa.txt           # Exa keys: used until Exa says they are out of credit
└── exa-team.txt      # Exa keys with their service key (admin=…): exact balances and promo expiry
```

- **File names.** `exa*.txt` and `tavily*.txt`, for example `exa.txt` or `exa-promo.txt`. Use only letters, digits, `-` and `_`. The file name becomes the start of each Account id.
- **Keys.** One key per line. Blank lines and lines starting with `#` are ignored; Windows line endings and a UTF-8 BOM are fine.
- **Nothing else is needed.** Tavily keys start from the free plan (1,000 credits a month) until Tavily reports their real balance. Exa keys start with an unknown balance.
- **Exa service key (optional).** `exa-xxxxxxxx  admin=<service key>` on the key's line turns on exact Exa balances and promo expiry dates for that key. Exa support has to enable service keys for the team. Without one, an Exa key's balance stays unknown even with settings lines: hints only make the broker spend promo credit before it expires.
- **Settings lines (optional hints)** matter only where the Provider reports nothing, mainly Exa promo credit without a service key, so the broker spends it before it expires: `# <allocation>: <limit> <monthly|once> [expires=<YYYY-MM-DD|ISO time|never>] [reset-day=<1-28>]`. The limit is in USD for Exa and credits for Tavily; a bare date means midnight UTC. For Tavily, `# free: <limit> monthly` changes the starting estimate and `# free: none` drops it. A `#` line whose text after the colon is not a number or `none` is an ordinary comment. A Provider-reported balance always wins over a hint.

  ```text
  # promo: 60 once expires=2026-12-01
  exa-xxxxxxxx
  exa-yyyyyyyy  expires=2026-12-15
  ```

- **Per-key expiry.** `expires=` after a key replaces the expiry of the file's `once` hints for that key. Trial keys usually expire on different days.
- **Running out.** A key that runs out is parked, not deleted: synced keys until a sync shows credit again, others until the 1st of next month (UTC).
- **Account ids** are the file name plus the first 8 hex characters of the key's SHA-256, for example `exa-promo-3f9a1c2e`. Removing a line removes its Account, but its saved spend stays in `pool-state.json`; put the key back and the Account continues where it was. Moving a key to another file gives it a new id.
- **Mistakes are skipped, not fatal.** An unusable line (too short, an example value, control characters, a bad `expires=`, or an `admin=` that is unusable or not on an Exa key) is skipped. A file with a bad settings line, or a bad file name, is skipped as a whole. A key that is already listed in an earlier file (by file name), or used by an Account in `config.json`, is skipped too. pi shows each case by file and line number, never the key. With no usable key at all the Gateway still runs, and uses the first key you save.
- **When they are read.** Only the process that runs the Gateway reads key files: when it starts, and before the next request or status after a file changed (once the change is 250 ms old). Offline status, `doctor` and joining another process's Gateway never read them. After each read the Gateway writes `keys.index.json` next to the config, which lists the ids and Allocations of the key-file Accounts but no keys, so offline `status` can show them. The background process restarts itself after an edit to `config.json`.
- **Placeholders.** Once key files hold a usable key, Accounts in `config.json` whose key is still an example value (such as `REPLACE_…` from older versions of `init`) are removed from `config.json`. Until then, status lists them as "not set up" and never counts their Allocations as credit.
- Keys stay only in the key files: they are never copied into `config.json`. Keep the folder out of cloud sync and Git.

### What the extension does in every pi session

- **Runs the gateway in a background process** ([ADR 0003](docs/adr/0003-gateway-runs-in-its-own-process.md)). The first pi process that finds nobody serving starts it; all pi processes share it, and it outlives them. It exits a day after the last pi session closed. If it cannot run (no Node binary), a pi process serves instead and another takes over when it exits.
- **Points pi-web-access at the broker for this pi process.** It sets `EXA_BASE_URL` and `TAVILY_BASE_URL` (which pi-web-access reads on every request and which win over `web-search.json`) and `PI_SEARCH_BROKER_TOKEN`. It never overrides or removes your provider keys. Everything is restored when the last session ends. Commands the agent runs in bash inherit these variables, but the token only works against the loopback gateway. Set `"pi": { "wireEnvironment": false }` to opt out; then the extension also leaves `web-search.json` alone.
- **Warns at session start** (in the UI) about skipped key-file lines, or if pi-web-access would not authenticate to the broker: wrong key source, or `TAVILY_API_KEY_n` set. It shows the exact fix. It also warns when this process joined a gateway it cannot control (a different gateway token), or could not take the port at all.
- **Shows remaining credits in the footer** while a Gateway serves (` [shared]` when another pi session, not the background process, owns it). When this process cannot run one, the footer says why instead of showing credit: `search: broker not running (see /broker doctor)`.
- **Tells every session when a Provider is down.** If none of a Provider's keys can serve, the footer says `exa DOWN (0/1)` and each session gets one message saying which keys fail and why, within about a minute. New keys are checked as soon as the gateway sees them, without spending credit: Exa with an empty search request, Tavily with its balance sync. A check that gets no clear answer is repeated a minute later.
- **Adds `/broker`:**

  ```text
  /broker status                                     accounts and remaining credits (the default)
  /broker enable <account>                           re-enable an account
  /broker disable <account>                          park an account
  /broker set-spent <account> <allocation|month> <amount>  correct local spend to the provider dashboard value
  /broker reconcile [account]                        sync balances from the Providers now
  /broker doctor                                     check that pi-web-access really goes through the broker
  ```

`"exaApiKey": "$PI_SEARCH_BROKER_TOKEN"` in `web-search.json` matters: this explicit source wins over any `EXA_API_KEY` / `TAVILY_API_KEY` you have exported, and without an Exa key pi-web-access would silently use the keyless Exa MCP endpoint and bypass the broker. Run `/broker doctor` to check.

### Accounts in config.json (optional)

Key files cover most needs. For an Account whose key should come from an environment variable or a password manager, or that needs an Exa `adminKey` or a Tavily `projectId`, add it to `config.json` **on your own machine only**. Never paste it into a chat. Example (all keys and dates are fake):

```json
{
  "gateway": { "host": "127.0.0.1", "port": 19473, "token": "the 64-character random token generated on first start" },
  "accounts": [
    {
      "id": "exa-account-1",
      "provider": "exa",
      "apiKey": "$EXA_KEY_ACCOUNT_1",
      "adminKey": "!op read op://Private/exa-account-1/service-key",
      "allocations": [
        { "id": "promo", "limit": 70, "period": "once", "expiresAt": "2026-11-29T00:00:00Z" },
        { "id": "free", "limit": 10, "period": "monthly", "resetDay": 1, "startsAt": "2026-11-29T00:00:00Z" }
      ]
    }
  ]
}
```

Key sources follow pi's own syntax:
- `"$NAME"` or `"${NAME}"` reads an environment variable.
- `"!command"` runs a trusted local command (5 s timeout).
- `"$$..."` escapes a literal leading `$`.
- Anything else is a literal key.

Every `id` must be unique, across `config.json` and key files. Reading config validates its structure and credential source syntax, but never resolves Account credentials. CLI inspection (`status`, `fragment`, `doctor`), remote Broker control and joining an existing Port owner work even when provider credentials are unavailable; `!command` sources are not executed for them. `doctor` checks Gateway access and pi-web-access wiring, not provider credentials, and never starts a Gateway or triggers takeover.

A local Gateway first binds the Port, then reads key files and resolves **all** `config.json` credentials, rejecting missing values or duplicate resolved keys before loading or saving Account pool state. Placeholder Accounts (keys that are still example values) are skipped; with nothing else to serve, the Gateway runs without Accounts and pi says there are no keys yet. This also applies to takeover: a client without usable credentials can inspect the broker but cannot become the Port owner. Failed startup releases the Port without changing saved spend; a later takeover retries the current key files and credential sources. The provider dashboard is the source of truth for limits and expiry dates.

Optional settings:

| Setting | Default | Meaning |
|---|---|---|
| `totalTimeoutMs` | 50000 | Total time budget per request (max 55000), kept below pi-web-access's 60 s timeout |
| `attemptTimeoutMs` | 30 s per route | Global per-attempt override. Remove it if an older config sets it to 10000 |
| `maxTransientRetries` | 2 | Retries on Exa 503 `SERVICE_OVERLOADED` |
| `reconcileIntervalMs` | `3600000` (1 hour) | How often Provider balances are synced (min 120000). Syncing also happens at startup and when a key runs out of credit. `0` turns off everything the broker asks Providers by itself: balance syncs and checks of new keys |
| Account `reconcile` | `true` | Set to `false` to keep that account on its configured Allocations and never sync it |
| Account `projectId` | — | Tavily only: sends `X-Project-ID` |
| `pi.wireEnvironment` | `true` | Whether the extension sets the base URLs and token variable, and fills in `web-search.json` |

Edits to key files are used by the next search. Edits to `config.json`, and updates of the broker itself, are picked up within about 10 seconds: the background process hands its port to a new one without dropping requests. If the new code or config does not load, the old process keeps serving and `broker.log` says why. After changing the port or gateway token, also `/reload` each open pi session, and exit sessions that still run 0.7.x: one of those could start serving on the old port with the same state file.

## Standalone mode (no extension)

1. `npm start` (keep it running), or `node src/cli.mjs serve`. It follows edits to key files, but not to `config.json`. Ctrl+C (or SIGTERM) lets in-flight searches finish and saves their spend before the port is released; press Ctrl+C again to quit at once.
2. Run `npm run init` once: it creates the config, the `keys` folder and `web-search.fragment.json`. Put your keys in the key files. Merge the fields from `web-search.fragment.json` (`node src/cli.mjs fragment` prints it) into `~/.pi/agent/web-search.json`. **Merge them; don't overwrite the file.**

   ```json
   {
     "exaApiKey": "$PI_SEARCH_BROKER_TOKEN",
     "exaBaseUrl": "http://127.0.0.1:19473/exa",
     "tavilyApiKey": "$PI_SEARCH_BROKER_TOKEN",
     "tavilyBaseUrl": "http://127.0.0.1:19473/tavily",
     "searchRouting": {
       "providers": ["exa", "tavily"],
       "fallbackOn": ["quota", "transient", "network", "invalid-response", "empty"]
     },
     "workflow": "none"
   }
   ```

3. Export `PI_SEARCH_BROKER_TOKEN` (the `gateway.token` value) in the environment pi starts from.
4. Run `npm run doctor` from that same shell.

**Configuration pitfalls**:

- **Key precedence.** A *plain* `exaApiKey` / `tavilyApiKey` value in `web-search.json` is overridden by an exported `EXA_API_KEY` / `TAVILY_API_KEY`. If those hold real provider keys, pi sends them to the broker, which answers 401, and pi treats 401 as an auth error with **no fallback**. The `"$PI_SEARCH_BROKER_TOKEN"` form is an explicit source that always wins.
- **No Exa key means the broker is bypassed.** If no Exa key resolves, pi-web-access silently uses the keyless Exa MCP endpoint (`mcp.exa.ai`) and never contacts the broker.
- **`TAVILY_API_KEY_1..20` should be unset.** They do not bypass the broker. pi-web-access sends those real keys to `tavilyBaseUrl` first, each gets a 401 from the broker, and only then does pi send the token. That wastes round trips and hands real keys to the local process.
- **`EXA_BASE_URL` / `TAVILY_BASE_URL`** override the config base URLs.
- **A top-level `provider` / `searchProvider`** in `web-search.json` overrides `searchRouting`. A single provider (such as `"tavily"`) has no cross-provider fallback, and neither does a provider the model passes explicitly (`provider: "exa"`): an exhausted broker is then a hard error. A list such as `"searchProvider": ["exa", "tavily"]` (or `"all"`) is different: every search queries them **in parallel** and merges the results, and if one fails (for example the broker answers 429 because all of that provider's keys are out of credit), the others' results are still returned, with the failure listed under "Provider errors". Only when all of them fail does the search fail (or, when `searchRouting` is configured and every failure is one of its `fallbackOn` kinds, continue with its untried providers). That costs both providers on every search. pi-web-access trims and lower-cases these values; a string it does not know (such as `"exa,tavily"`) silently becomes `"auto"`, which `/broker doctor` points out.
- **Exhaustion replies.** When every account is used up the broker answers **429** (pi: `quota`). When every attempt failed for temporary reasons it answers **503**, or **504** after a timeout (pi: `transient`). Keep both `quota` and `transient` in `searchRouting.fallbackOn` so pi falls back to the other provider.
- **Exa `/contents`** only carries traffic if `fetchRouting.providers` includes `"exa"`. Otherwise only searches use the broker.
- **Loopback only.** pi-web-access allows loopback HTTP base URLs. Never expose the gateway beyond `127.0.0.1`.
- **Shared port, shared gateway token.** Processes joining the same Port owner must use the same gateway token. A different token cannot control the existing gateway and will receive 401; `/broker doctor` reports the mismatch without printing either token.

## Managing accounts (CLI)

```bash
npm run status                                  # live from the gateway, or read-only from pool-state.json if it is down
npm run doctor
node src/cli.mjs reconcile [ACCOUNT_ID]
node src/cli.mjs disable exa-account-1
node src/cli.mjs enable exa-account-1
node src/cli.mjs set-spent exa-account-1 promo 12.50
node src/cli.mjs set-spent tavily-account-1 monthly 230
```

`set-spent` corrects **the amount already spent** to match the dashboard: USD for Exa, credits for Tavily. Name a hint Allocation, or `month` for this month's spend on any key (what an unknown-balance Exa key shows). It does not set the remaining balance. It also clears the account's disabled state; any separate cooldown remains in effect. On keys whose balance is synced, the next sync replaces local figures anyway.

Changes to key files, expiry dates or the account list in `config.json` need no `/reload`. A standalone gateway (`npm start`) follows key files too, but must be restarted for `config.json`.

## Security and accuracy limitations

- Real keys never go into `pool-state.json`, `keys.index.json`, `/status`, logs, error bodies or pi session data. **Key files and `config.json` may contain literal keys**, so keep `~/.pi/agent/pi-search-broker` out of cloud sync and Git, or use `$ENV` / `!command` sources in `config.json`.
- `gateway.token` is a secret, too. With the extension it lives only in pi's process environment (`PI_SEARCH_BROKER_TOKEN`); in standalone mode protect the shell profile that exports it.
- Gateway discovery does not authenticate the Port owner: another local process that impersonates the broker's `/health` response can receive the gateway token when a client connects. Health checks and authenticated requests do not follow redirects, but that does not prevent direct local impersonation.
- Per-request spend is exact when the provider reports the cost (`costDollars.total`, `usage.credits`) and estimated otherwise. Between balance syncs, the last Provider-reported balance minus that local spend is the key's credit.
  - Tavily: assumes one key per Tavily account. Keys from the same account share one plan, and `/usage` cannot tell which account a key belongs to, so their balances would be counted twice. Promo or bonus credit is not broken out by `/usage`.
  - If saving state fails, a running broker pauses new attempts and retries the save before accepting another one. A restart or Port owner takeover can only load the last successful save and cannot reliably detect missing spend. After a storage failure or crash, check the provider dashboards or `/broker reconcile`, then use `set-spent` to correct local figures.
  - Balance reports lag behind billed searches: Exa's `/credits` by up to 5 minutes (documented), Tavily's `/usage` by more than 16 minutes (undocumented, observed; one hour is assumed). Local spend from that window before a report is subtracted again, so the broker errs on the side of less credit. A busy key can therefore look empty and be parked a little early; the next hourly sync (or `/broker reconcile`) corrects it.
  - Tavily may report `0` credits for a single call on threshold-billed endpoints.
  - Whether Tavily bills searches that fail or time out is undocumented. Timed-out attempts are counted as possibly billed.
- Exa draws soonest-expiring credits first, which matches the local order. The interaction between the monthly free grant and promo credits is undocumented; with a service key the reported balance covers both.
- **Account rules:**
  - Exa grants the monthly free $10 **only to a user's first team**, so pooled free accounts only work if they belong to different users.
  - Rate limits are per team (Exa) or per key (Tavily, likely).
  - Do not use rotation to evade either provider's terms of service.
- Months and `resetDay` are UTC.
- One gateway owns `pool-state.json` at a time. The extension enforces this through the port, so do not run a standalone gateway on a different port against the same config. On graceful shutdown the owner cancels balance checks and waits for in-flight searches to settle before releasing the port; an injected fetch that ignores cancellation and timeouts can delay shutdown indefinitely.
- Upgrading from 0.2.x: the first gateway of 0.3 or later starts `pool-state.json` from the old `state.json` and never writes the old file, so 0.2.x pi processes that are still open keep working until you `/reload` them. Spend recorded by those older processes after the upgrade is not carried over; check with `/broker reconcile` and `set-spent` if needed.
- Upgrading from 0.7.0: Tavily reports are now treated as lagging by up to an hour, like Exa's 5 minutes.
- Upgrading from 0.6.x: Provider balances are now synced hourly and applied (`reconcileIntervalMs` defaults to 1 hour; set `0` to keep the old behaviour of never syncing automatically). Exa keys from key files no longer assume $10 a month: without a service key their balance is unknown.
- Upgrading from 0.5.x or 0.6.0/0.6.1: the broker's folder is now `~/.pi/agent/pi-search-broker` (0.6.0/0.6.1 used `~/.config/pi-search-broker`; earlier releases an older name under `~/.config`). Move your folder there before starting 0.6.2; there is no automatic migration. The `import` command is gone: put keys in key files instead. Accounts already in `config.json` keep working.
- Upgrading from 0.7.x or older: a pi session is still serving with the old code, and `/reload` keeps it. Run `node src/cli.mjs daemon`, which waits for the port, then exit the pi session that has it (`lsof -nP -iTCP:19473 -sTCP:LISTEN` shows its pid). Other open sessions switch over by themselves.
- `/status` and `/broker status` show the most recent request metadata (provider, account, status, request id, cost). They never show queries.

## Development

```bash
npm run check
npm test
```

The tests use only the standard library and the built-in test runner. They need no external network access and no real provider credentials. Balance policy is tested through the balance-check module's interface with a real Account pool, `memoryStore`, controlled time and Provider replies; focused HTTP translation and Gateway shutdown tests remain separate.

Layout:

| Path | Purpose |
|---|---|
| `src/config.mjs` | Validated metadata and credential source syntax for inspection (the one owner of `$ENV` / `!command` / literal rules and Allocation checks); creates (with no Accounts), reads and atomically saves the config file, and removes Accounts from it; resolves and validates `config.json` credentials only for local Gateway startup |
| `src/files.mjs` | `atomicWriteJson`: temp file plus rename, mode 0600, shared by the config and pool state writers |
| `src/providers.mjs` | One policy object per provider (routes, headers, request preparation, cost rules, error classification, sanitizing, balance endpoint) plus the shared `ACTION` / `EFFECT` / `EXHAUST` constants |
| `src/broker.mjs` | Brokered request: runs one request across an account pool (attempts, rotation, retries, billing, exhaustion and unsaved-state replies) and returns `{status, body}` |
| `src/gateway.mjs` | Gateway: `start()` binds the Port, reads key files and resolves `config.json` credentials (skipping key-file duplicates and placeholder Accounts, which never serve), records the key-free key index, then loads the Account pool, removes replaced placeholders from `config.json` and, with syncing on, syncs balances (at startup, every `reconcileIntervalMs`, and when an account runs out); any failure releases the Port without writing Account pool state. `stop()` refuses new work, cancels balance checks, lets in-flight work settle and releases the Port. In between: auth, routing, body parsing and replies around the broker |
| `src/pool.mjs` | Account pool: accounts, their credit, health and spend; picks the account for each attempt (expiring credit first, then the most known credit, then unknown balances least recently used). `attempt()` runs one attempt on a Reservation that ends exactly once (`settle`, `settlePossiblyBilled`, `fail`; credit comes back if it never ends; a save that fails throws `StateNotSaved` with that ending); `recordBalanceCheck()` applies a Provider balance as the account's credit (parking or un-parking it); keeps the attempt log |
| `src/pool/health.mjs` | Account health: what each failure effect does to an account (disable, park when out of credit, cooldowns), what a Provider balance does to a park, and how it recovers (asking for the balance first when it can) |
| `src/pool/allocation.mjs` | Allocation calendar: windows, reset days, spending order, and when an out-of-credit account is worth retrying |
| `src/pool/credit.mjs` | Where an account's credit comes from: the last Provider-reported balance minus local spend since (until the next monthly reset), its Allocation hints, or unknown; the credit slices it is spent from |
| `src/pool/store.mjs` | Where pool state lives: `fileStore` (`pool-state.json`, optionally read-only; started once from a 0.2.x `state.json`, which is never written) or `memoryStore` |
| `src/reconcile.mjs` | Balance syncs: Tavily `/usage`, Exa `/credits` with a service key; one account at a time (spaced out) with a minimum gap per account, each result applied with `pool.recordBalanceCheck`; `soon(id)` runs a sync asked for too soon once the gap has passed. The Gateway syncs at startup, every `reconcileIntervalMs` and when an account runs out, and cancels syncs when it stops |
| `src/format.mjs` | Human-readable status: the footer line (live credit, or why the broker is not running) and the status report |
| `src/log.mjs` | `quietLogger`: an optional logger that never throws |
| `src/numbers.mjs` | Number helpers (`round6`, `isNonNegativeNumber`) |
| `src/clock.mjs` | Time for the brokered request (`now`, `sleep`, `timeout`: attempt timeouts, the deadline, backoff): `realClock`; tests pass a fake clock that fires timeouts on demand |
| `src/control.mjs` | Broker control: one interface (`health`, `status`, `enable`, `disable`, `setSpent`, `reconcile`) with HTTP and offline (read-only, from the state file plus the key-free `keys.index.json`, never key files) adapters here (offline status also lists placeholder Accounts as not set up) and an in-process adapter built by the Gateway; `connectControl` picks HTTP or offline for the CLI |
| `src/keys.mjs` | Key files: reads `keys/<provider>*.txt` (one Account per key, an optional Exa service key via `admin=`, optional Allocation hints from settings lines, ids from key fingerprints); the key folder a Gateway reads, which saves `keys.index.json` and removes replaced placeholders from `config.json`; reads the index for offline status; creates the key file templates. The only module that reads key files |
| `src/commands.mjs` | Account commands shared by the CLI and `/broker`: parser, usage text, result formatting |
| `src/daemon.mjs` | The background process: `startDaemon()` starts it; run directly, it serves and hands its port to a successor when code or `config.json` changes |
| `src/host.mjs` | Process singleton used by the extension: on first start creates the config and key file templates and fills in missing `web-search.json` key settings; decides with one look at the port whether this process is the Port owner, a client or offline, and hands out one view (`role`, `control`, `issue`, `url`); takeover (not while waiting for keys), environment wiring, and doctor as this process sees it |
| `src/doctor.mjs` | pi-web-access wiring: checks Gateway access and wiring without resolving Account credentials, reading key files or starting a Gateway, and fills in the key settings `web-search.json` lacks (for the host); words broker-control problems for doctor and the host |
| `extension/index.js` | The pi extension |
| `src/cli.mjs` | Standalone CLI (`main(argv)` is exported for tests); `serve` drains on Ctrl+C / SIGTERM |
| `scripts/check.mjs` | Syntax-checks every module (`npm run check`) |

Re-run the pi-web-access audit ([docs/research/pi-web-access.md](docs/research/pi-web-access.md)) whenever pi-web-access is upgraded: a new Exa/Tavily endpoint there would return 404 here, which pi classifies as `unknown` (no fallback).
