# Configuration reference

spoochie reads three things, in this order of strength:

1. **The organization policy**, one JSON file an administrator installs on every machine. What it sets wins.
2. **The person's `config.json`**, in `~/.claude/spoochie/` (or `$SPOOCHIE_HOME`), changed with `spoochie config` and `spoochie nostr`.
3. **Environment variables**, for the daemon and the CLI. Most exist for tests and special setups.

`spoochie doctor` shows the policy in force and every setting that matters.

## Organization policy

| Platform | Path |
| --- | --- |
| macOS | `/Library/Application Support/spoochie/policy.json` |
| Linux | `/etc/spoochie/policy.json` |
| Any | the file `SPOOCHIE_POLICY` points to, only when the platform file does not exist |

```json
{
  "$comment": "Managed by IT. Questions: #it-help",
  "relays": ["wss://relay.example.org", "wss://relay2.example.org"],
  "guardian": true,
  "aside": true,
  "transcript": false
}
```

| Key | Type | Effect when set |
| --- | --- | --- |
| `relays` | 1 to 8 `wss://` URLs | Everyone reads and publishes only there, including to contacts whose own relays are elsewhere: a contact outside the organization has to listen on these relays to be reached. The person's own `spoochie nostr --relays` is saved but ignored. `ws://` is accepted only for `localhost` and `127.0.0.1`. |
| `guardian` | boolean | The topic watcher is forced on or off. |
| `guardianCommand` | list of 1 to 16 strings | The watcher's program instead of `claude -p`, for machines without Claude Code. The program first, then its arguments. It reads the prompt on stdin and prints one line of JSON. See [OTHER-AGENTS.md](OTHER-AGENTS.md). |
| `aside` | boolean | Whether incoming spoochies go to a separate read-only Claude (on) or into the person's own session (off). |
| `transcript` | boolean | Whether a conversation's transcript may be published as an Artifact. |
| `$comment` | anything | Ignored. Use it to say who manages the file. |

Every key is optional. A key the policy leaves out keeps the person's choice.

Some rules are deliberate:

- **The policy never writes into anyone's `config.json`.** Each person's own values stay there, and deleting the policy file brings them back.
- **An unknown key or a wrong type makes the whole file invalid.** A typo like `"gaurdian"` must not leave the watcher off on a whole fleet without anyone noticing. An invalid file does not lift the rules either: a running daemon keeps the last version it read whole, with the watcher forced on, and one that never read a good version gets only the watcher forced on. `doctor` reports it as a FAIL with the reason.
- **`SPOOCHIE_POLICY` cannot replace the organization's file.** It is for trials and tests, and it is read only on a machine with no file at the platform path.
- **A running daemon picks up a changed file without a restart:** `guardian`, `aside`, `transcript` and `guardianCommand` from the next message, `relays` within five minutes, on its next reconnect.
- **A person who changes a setting the policy decides is told so,** with the policy's path. Their value is kept, but the policy wins while the file is there.

### Running your own relays

Point `relays` at relays you run, and spoochie traffic never leaves your network. Any relay that implements NIP-01 and accepts kind 1059 events of at least 128 KB works. A full group roster needs that much (see [PROTOCOL.md](PROTOCOL.md)). Run two, so one restart doesn't stop delivery.

Everyone who should talk to each other must share at least one relay. So roll out the policy to every machine before people invite each other, or include one public relay in the list during the transition.

## config.json

Set with `spoochie config --<key> on|off` unless noted. The defaults are what a fresh install has.

| Key | Default | Command | Meaning |
| --- | --- | --- | --- |
| `human` | system user | `--human <name>` | The name others see you by. |
| `guardian` | on | `--guardian` | The topic watcher (Haiku via `claude -p`), one call per message received. It fails closed: if it cannot judge, the message waits for you. |
| `guardianCommand` | `claude -p` | `--guardian-command '["/path/to/program","arg"]'`, or `default` | Another program for the watcher, as a JSON list. It reads the prompt on stdin and prints one line of JSON. For a machine without Claude Code: [OTHER-AGENTS.md](OTHER-AGENTS.md). |
| `aside` | on | `--aside` | Incoming spoochies go to a separate read-only Claude, not the session you work in. |
| `asideCopy` | on | `--copy` | That Claude works on a clean git worktree of HEAD, not your checkout. Uncommitted files are not in the copy. |
| `transcript` | off | `--transcript` | Publish the transcript as an Artifact on open and on every turn. |
| `eraseOnClose` | on | `--erase` | Closing deletes the conversation locally and asks the relays to drop what was sent. |
| `nostr.relays` | seven public relays | `spoochie nostr --relays wss://a,wss://b` | Where you read and publish. The organization policy overrides it. |

`contacts`, `groups`, `invites`, `keys` and `nostr.sk` are written by spoochie itself. Don't edit them by hand. The file is mode 0600, and on macOS `spoochie keychain on` moves the secrets into the keychain.

## Environment variables

The daemon runs as a service (launchd on macOS, a systemd user unit on Linux) with the environment the service manager gives it, plus a `PATH` of the system directories and the ones holding `bun` and `claude`. A variable exported in your shell does not reach it, which is why fleet settings go in the policy file and not in variables. The variables below matter for the CLI, for a daemon started by hand, and for tests.

| Variable | Values | Default | Use |
| --- | --- | --- | --- |
| `SPOOCHIE_HOME` | path | `~/.claude/spoochie` | Where config, threads and the daemon socket live. A daemon per home. |
| `SPOOCHIE_POLICY` | path | platform path above | Another organization policy file, for a trial or a test. Ignored when the platform file exists. |
| `SPOOCHIE_NOTICE` | `dialog`, `terminal`, a program | `dialog` on macOS, `terminal` elsewhere | How an incoming spoochie is announced. |
| `SPOOCHIE_WINDOW` | `background`, a program | window on macOS, background elsewhere | How the read-only Claude runs. |
| `SPOOCHIE_ASIDE_MODEL` | model name | Sonnet | Model for the read-only Claude. |
| `SPOOCHIE_ASIDE_BUDGET` | dollars, `0` for none | `1.00` | Spend cap per background answer. |
| `SPOOCHIE_ASIDE_PERMISSIONS` | Claude Code permission mode | `auto` | `default` asks before every tool. |
| `SPOOCHIE_OFFLINE` | `1` | unset | Don't check GitHub for a newer release. |
| `SPOOCHIE_KEYCHAIN_OFF` | `1` | unset | Never touch the macOS keychain. |
| `SPOOCHIE_ORIGIN` | `owner/repo` | this repository | Where a fork's plugin and binaries come from. |
| `SPOOCHIE_NOSTR_DIR` | path | unset | Tests only: a shared directory instead of relays. |
| `SPOOCHIE_WINDOW_POS`, `SPOOCHIE_WINDOW_CLICK`, `SPOOCHIE_OPEN_CMD`, `SPOOCHIE_DAEMON_CMD` | | unset | Tests only. |

Up to 0.10 the variables had Spanish names (`SPOOCHIE_AVISO`, `SPOOCHIE_VENTANA`, `SPOOCHIE_APARTE_*`, `SPOOCHIE_SIN_RED`, `SPOOCHIE_ORIGEN`). They are still read.
