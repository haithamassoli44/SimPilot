# Security policy

## Supported versions

Only the latest release receives fixes. SimPilot is pre-1.0: a fix may require upgrading to the next minor version.

| Version | Supported |
|---|---|
| 0.2.x | yes |
| < 0.2 | no |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub:
**Security → Report a vulnerability** on <https://github.com/haithamassoli44/SimPilot>.

Include the SimPilot version (`git describe --tags` or `package.json`), macOS/Xcode/SimSlim versions, the
commands involved, and what you expected versus what happened. SimPilot is maintained in spare time, so answers
are best effort; confirmed issues are fixed in a patch release with a CHANGELOG entry that credits the reporter
(unless you prefer not to be named).

## Scope and threat model

SimPilot is a local, single-user tool. It runs with the invoking user's privileges and has no network component:
it opens no ports, talks to no server, and collects no telemetry.

What it does on the machine, and what is in scope:

* **Commands.** It runs `xcrun simctl`, `simslim`, `ps`, `sysctl`, `plutil` and `launchctl` with argument
  arrays, never through a shell. `simpilot run -- <cmd>` executes the command you pass it, as you.
* **State.** `~/Library/Application Support/simpilot/state.db` (SQLite) and `~/.config/simpilot/` hold pool
  configuration, leases, queue tickets, events and validation findings. Lease tokens are random UUIDs that protect
  against *accidental* misuse by other agents on the same account; they are not an authentication boundary against
  a process running as the same user, which can read the database anyway.
* **launchd.** `simpilot daemon install` writes `~/Library/LaunchAgents/io.github.simpilot.reconcile.plist`, which
  runs `simpilot cleanup` every 30 s as the user.
* **Agent instructions.** `simpilot agents install` edits a delimited block in `~/.claude/CLAUDE.md` and
  `~/.codex/AGENTS.md` (a one-time backup is kept).
* **Simulators.** It only ever shuts down, boots or re-profiles simulators listed in its `pool` configuration. It
  never erases, deletes or creates simulators and never kills processes.

Examples of issues we want to hear about: a way to make SimPilot touch a simulator outside its pool, execute
something other than the configured commands, write outside its own files and the two agent-instruction files, or
lose or corrupt state so that two agents get the same simulator.

Out of scope: anything that requires an attacker who already runs code as your user (they can do all of the above
directly), and vulnerabilities in Xcode, `simctl` or SimSlim themselves (report those upstream).

## Privacy

Unified-log lines and findings recorded by `simpilot validate` stay in the local database. Benchmark output and
`--json` results can contain simulator UDIDs and project directory names: review them before sharing.
