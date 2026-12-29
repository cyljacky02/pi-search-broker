# The Gateway runs in its own background process

The Gateway used to run inside whichever pi process bound the Port first. Users keep dozens of sessions open for weeks, so one arbitrary, unmarked session decided which keys and which code everybody used. `/reload` could not fix that: Node keeps imported `.mjs` modules for the life of a process (checked in pi 1.12.0: an edited module still runs its old code after `/reload`). The first pi process that finds nobody serving now starts a detached background process (`src/daemon.mjs`); every pi process is its client.

It looks for changes to its own code and `config.json` every 5 seconds. On a change it starts a successor that inherits the listening socket, loads the new code and config, and only then takes over: the old process stops accepting, finishes what it accepted, saves, and exits. Connections made meanwhile wait in the socket's queue. The old process keeps a second handle on the socket until the successor serves, so if the successor fails at any point it serves again and no waiting request is lost. A swap waits for a moment without requests, at most 10 minutes.

## Considered options

- **Forward `/reload` to the Port owner.** Rejected: someone must still remember it, and it cannot load new code.
- **No central process: every session serves itself, sharing SQLite state.** Rejected: with 60 processes the slowest writes took 361 ms, `node:sqlite` is missing from the oldest supported Node, and every open session would need a restart to join.
- **launchd / systemd.** Rejected: an installer per platform for what any pi process can do on demand.
- **Stop, then start the new process on the same port.** Rejected: every restart refuses connections, and an open session running older code can take the Port in the gap.

## Consequences

- Where the background process cannot run (no Node binary), a pi process still serves in-process as before, with a warning.
- It keeps the environment of the pi process that started it, so `$NAME` sources in `config.json` resolve from there.
- It serves with no Accounts at all and picks up the first key when it is saved.
- Open pi sessions look at it once a minute, so it exits only a day after the last one closed, or a minute after its code is uninstalled. Its log is `broker.log` next to the config.
- pi processes that loaded 0.7.x or older are clients like any other while it runs, but could take the Port if it were gone.
- Only the port keeps two processes from writing `pool-state.json`. After a port change, a session still running 0.7.x could serve on the old port with the same file; such sessions must be exited first.
- It uses Node's undocumented `server._handle`: the public ways to pass a socket make the receiver accept at once.
- Every reply closes its connection. A reused connection could close just as a request is sent on it during a swap.
