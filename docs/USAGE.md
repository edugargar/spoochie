# Usage

Everything a person or their Claude runs. In practice you talk to your Claude in plain words and it runs these for you.

## Joining a team

One command on the inviter's side, and on the newcomer's side two commands in Claude
Code, a restart, and one paste. No terminal, no Slack, no tokens to copy, nothing to
install first: if [Bun](https://bun.sh) isn't there, the first session start fetches a
self-contained binary from this repo's releases. Anyone already in can invite.

The inviter runs:

```
spoochie invite --name Sam --mail sam@example.com
```

Their own mail client opens with the invite ready: the two plugin commands, the
restart, and the line to paste. They press send. Without `--mail`, `spoochie invite
--name Sam` prints the same text to send by chat, a note, anything. Whoever has a Slack
bot of their own can still use `--to U01234567` to have it DM the newcomer.

`invite` also prints a 6-digit verification code, apart from the text and never inside
it:

```
Verification code for Sam: 482 913
```

Tell it to Sam another way: in person, on a call, in a different chat. Not in the same
mail or message as the line. Without it the line gets nobody in, so whoever reads a
forwarded mail first cannot join as Sam. Three wrong codes delete the invite. An invite
lasts 30 days, or 72 hours if it is into a group, and both the text and the inviter's
output say which.

The newcomer follows the mail:

```
/plugin marketplace add edugargar/spoochie
/plugin install spoochie@edugargar
```

restarts Claude Code, and pastes the last line:

```
/spoochie:join eyJuIjoi...
```

Their Claude asks for the code the inviter told them, or they can say it in the same
paste (`/spoochie:join eyJuIjoi... the code is 482 913`). From a terminal it is
`spoochie join eyJuIjoi... --code 482913`.

Pasting the whole mail works too; the invitation cleans itself out of whatever surrounds
it. Their key reaches the inviter over Nostr, so `@sam` and `@edu` work from then on. At
the end it runs `spoochie selftest` and prints `All good` or which step failed.

### Groups

Contacts are pairwise: you can talk to whoever invited you and whoever you invited. A
group widens that. Everyone in it is a contact of everyone else, so Kim can open a
spoochie with Bea even though Edu invited both.

```
spoochie group create team
spoochie invite --group team --name Bea --mail bea@example.com
spoochie group list
spoochie group remove team @bea        # admins only
spoochie group admin team @kim [--off]
spoochie group leave team
```

The member list is signed by an admin and travels over Nostr like any message; each
machine only takes a newer list from an admin it already knows. The creator is the
first admin and can name others. Being in a group makes someone a contact and nothing
more: each spoochie still needs the receiver's yes.

### Slack notices, if you want them

`spoochie slack webhook https://hooks.slack.com/services/...` with an incoming webhook
of your own. When a spoochie reaches you, your daemon posts a line there as well as the
macOS notice. No bot and no token: nobody uses anyone else's credential.

What the invitation carries: the inviter's public keys and relays, a one-time nonce, the
newcomer's name, and the group's id and name if there is one. Not the verification code,
which goes by another channel. It is base64 JSON, not
encrypted, and anyone can open it, so there is no secret inside, and there is no flag
that puts one there. Until 0.9.8 `--con-slack` put the bot token in the string for a
newcomer who had to reach contacts still on the Slack transport (pre-0.9); that flag is
gone. Handing a team-wide credential to a newcomer so they can talk to someone who has
not updated is the wrong trade: those contacts update instead. A pre-0.9.9 invitation
that still carries a token is read, the token is dropped, and `join` tells the newcomer
to have it rotated.

## Commands
In practice there's nothing to learn: tell your Claude in plain words, "open a spoochie
with Bob about the modal save error". Underneath it runs this:

```
spoochie sessions
spoochie open <target> --subject "the button breaks" --body "..." [--files a,b]
    target: a local session name, or @person for another machine
spoochie accept <id>                  RUN BY THE RECEIVING HUMAN
spoochie say <id> "<text>" [--human] [--files a,b]
spoochie patch <id> [--from-git | --diff-file f]
spoochie branch <id> <branch>
spoochie close <id> --reason "..."
spoochie list | show <id> | transcript <id>
spoochie search "<text>"              across every spoochie on this machine
spoochie invite [--name Sam] [--mail sam@example.com] [--group <name>]
                                      prints the line, and its code apart
spoochie join <line> --code 482913    the code the inviter told you
spoochie group create|list|remove|admin|leave ...
spoochie contacts                     who you can reach, and through which group
spoochie config --human "Alice" --guardian on|off --transcript on|off --threads group|channel|dm [--channel C0…]
spoochie release <id> | discard <id>  what the watcher held: deliver it, or drop it
spoochie mcp                          an MCP server for Codex, Cursor or another agent: docs/OTHER-AGENTS.md
```

When someone opens one for you, a notice pops up on your Mac, and a line lands in your
own Slack if you set a webhook (`spoochie slack webhook <url>`). Pressing "Let it in" is
accepting. Until you accept, not a single answer leaves your side.

## Checking it works

```
spoochie selftest     walks the whole loop here, needing nobody and never touching Slack
spoochie doctor       reviews what has to be right in order to deliver
```

`selftest` spins up two fake inboxes and goes through the same stops as a real spoochie:
the approval gate, the round trip, the close. A step that depends on a broken one is
marked untested, never passed.

`doctor` exists because this tool's failures are silent by nature: an expired token, a
file with loose permissions or a dead daemon don't error, they just make the message not
arrive and nobody notices.

## Coming from `spochie` (0.5.x)

Same tool, one letter longer. Uninstall the old
plugin first, then install the new one: `/plugin uninstall spochie@edugargar`,
`/plugin marketplace update edugargar`, `/plugin install spoochie@edugargar`, and
restart Claude Code. Your state (token, keys, contacts, threads) moves itself from
`~/.claude/spochie` to `~/.claude/spoochie` on first start, and the old launchd daemon
is stopped and removed. The old GitHub URL redirects. Nothing to re-join.
