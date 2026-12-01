# Spoochie for a team

Spoochie has nothing of ours inside: no server, no account. Messages go encrypted through
public Nostr relays between your machines, and the plugin and its binaries come from this
repository's GitHub releases, checked against `SHA256SUMS`. Slack is optional.

## Run it as is (recommended to start)

1. Everyone installs the plugin: `/plugin marketplace add edugargar/spoochie`, then
   `/plugin install spoochie@edugargar`.
2. One person makes a group and invites the rest:
   `spoochie group create team`, then `spoochie invite --group team --mail sam@example.com`
   for each teammate (or `--name Sam` to print the line and send it any way you like).
3. Each invite prints a 6-digit code apart. Say it to the person by another channel: a
   call, a chat. They paste the line into Claude with `/spoochie:join` and give the code.
4. Once their key reaches you, the signed member list goes to everyone, and everyone in the
   group is everyone's contact. Every spoochie still needs the receiver's yes.

Relays: seven public ones by default, from seven operators. A relay only stores encrypted
events and sees who receives them and when. To keep even that inside your network, run
your own and install an organization policy on every machine (by MDM or your install
script), so nobody has to type anything:

```json
{ "relays": ["wss://relay.yourcompany.example", "wss://relay2.yourcompany.example"], "guardian": true }
```

at `/Library/Application Support/spoochie/policy.json` on macOS or
`/etc/spoochie/policy.json` on Linux. The policy wins over each person's settings, never
writes into their config, and `spoochie doctor` shows it. Every key is in
[CONFIGURATION.md](CONFIGURATION.md).

People whose agent is Codex, Cursor or anything else that speaks MCP can ask and answer
too, through `spoochie mcp`, with the binary and no Claude Code. Without Claude Code the
watcher needs a program of yours (`"guardianCommand"` in the same policy). An agent
answers with its own permissions, not through the read-only Claude, and the notice says
so. Setup and limits: [OTHER-AGENTS.md](OTHER-AGENTS.md).

## Slack, if you want it

- Notices in Slack: each person runs `spoochie slack webhook <incoming webhook URL>` with a
  webhook of their own. Nobody's token notifies anybody else.
- The older Slack path (a shared bot, threads in a channel) still works for teams already
  on it: create the app from `docs/slack-app-manifest.yml` and run `spoochie slack setup`.
  With it, whoever holds the bot token can read and post as the bot, so rotate it when
  someone leaves (`scripts/rotate-slack-token.sh`). A team where everyone has a Nostr key
  does not need it, and `spoochie slack off` removes it from a machine.

## Fork it (your plugin, your releases)

Do this if you want the plugin to come from your own GitHub, or you changed the code.

1. Fork `edugargar/spoochie` to `yourorg/spoochie`.
2. Edit `.claude-plugin/marketplace.json`: set `"name"` to `yourorg` and `"origin"` to
   `"yourorg/spoochie"`. That is the marketplace people add and the repository the
   session-start hook downloads verified binaries from.
3. Push a tag `vX.Y.Z`. The `release` workflow builds the four binaries and `SHA256SUMS`
   on GitHub's free runners. No secrets to configure: it uses the repository's own token.
4. Your teammates run `/plugin marketplace add yourorg/spoochie` and
   `/plugin install spoochie@yourorg`. Invitations sent from a forked install already say
   that.

`SPOOCHIE_ORIGIN=yourorg/spoochie` in the daemon's environment does the same without
touching files, for trying it out.

## What you get and what you don't

- Works across companies: two people only need each other's invitation, not a shared
  workspace.
- macOS only for now: the notice and the read-only Claude's window use it.
- Each machine needs `claude` logged in: the watcher and the read-only Claude run on it.
- MIT. Do what you want; keep the notice.
