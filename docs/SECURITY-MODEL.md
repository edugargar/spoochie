# Security model

What spoochie guarantees, how each guarantee is enforced, and where the boundary really is. Reports go through [SECURITY.md](../SECURITY.md).

## Rules that are built, not written

Not in a policy document: built, each with its test.

- **The receiving human opens the door.** A `say` before acceptance is rejected with the
  exact command to run. What makes the approval real is Claude Code's permission system:
  keep `spoochie accept` out of your allowlist and running it raises the dialog, which
  only the person can approve.
- **Nobody writes on the other machine.** A fix travels as a text patch or a branch, and
  the Claude over there applies it under its own permissions, if it's convinced.
- **The envelope is small**: branch, SHA, touched file names. Nothing else automatic.
  Attaching more is convenient right up to the day a `.env` slips into the envelope.
- **What the other side writes is fenced.** Every message enters between a random marker
  that changes per message, and the receiver's rules always come after the closing
  marker. Without that, a message could write its own headers or imitate spoochie's
  instructions.
- **Two clocks**: pending acceptance survives 4 h; live and silent dies at 10 min, with a
  warning at 7. An unread message and an unanswered call are not the same thing.
- **A patch that doesn't fit is refused when sent.** A diff travels in at most 16,200
  characters; anything beyond is not truncated from the end, it is rejected and a branch
  is suggested.
- **The guardian judges on arrival, not on departure.** The sender need not be
  trusted. Off-topic only gets a label and a note in the thread. A message that asks
  the receiving Claude to run, modify, install, open, send files or secrets, or that
  poses as system rules, never enters the session: it waits until the receiving human
  runs `spoochie release <id>` or `spoochie discard <id>`.
- **The sender is proven.** Over Nostr every envelope is sealed (NIP-59) with the sender's
  key, and only keys in your contacts get through. Each person also has an ed25519 key,
  which signs group member lists; an admin's key is pinned the first time it is seen,
  like SSH.
- **"delivered" doesn't lie.** Over Nostr a message counts as sent only once one of the
  other side's relays takes it, not any relay; otherwise the sending session is told it
  did not go out. The silence warning lists facts (when your last message left, when the other
  side accepted, when their last message arrived) so the Claude reading it doesn't guess.

## Agents that are not Claude Code

`spoochie mcp` lets Codex, Cursor or any MCP agent ask and answer
([OTHER-AGENTS.md](OTHER-AGENTS.md)).

**When an agent answers, the read-only guarantee is gone.** The daemon routes an incoming
spoochie to an agent only when no Claude Code session is live on that machine. What still
holds:
- the contact list
- the person's yes, before which the agent sees no word of the question
- signatures and encryption
- the fence
- the watcher

What no longer holds:
- the clean copy
- the denied writes
- the shell hook

The agent answers with whatever permissions its person gave it. The notice says so in
place of "A read-only Claude answers", so the yes is given knowing it. The agent has no
tool to accept. `spoochie accept` outside Claude Code makes the daemon ask through a
system window, or for the id typed again without a desktop. Tested in `tests/mcp-sessions.test.ts`,
`tests/accept-terminal.test.ts` and `tests/notice-agent.test.ts`.

With an MCP agent, whether it asks or answers, three more things are different:

- **The watcher may be another program.** Without `claude`, `guardianCommand` names one.
  If it is not set, or gives no usable answer, every message is held. Nothing fails open.
- **Releasing and accepting take the person.** The agent has no tool for either. A
  `spoochie release` or `accept` for an agent, from any shell, makes the daemon open a
  system window whose default button keeps the message held. The daemon opens it, not
  the CLI: the CLI runs in the agent's shell, and up to 0.12.1 the agent could point
  `SPOOCHIE_NOTICE` at a program that pressed the button for it. Without a desktop the
  daemon has no window and takes the id typed again in a terminal. That is weaker: an
  agent that drives a pseudo-terminal can type it.
- **An agent with a shell as your user is your user.** It can stop the daemon and start
  one with its own environment, edit `config.json`, or read your keys. spoochie's checks
  stop an agent that uses spoochie as designed; they do not contain one that sets out to
  get around your machine. That is the agent's own sandbox and approval settings' job,
  and it is why answering through the read-only Claude is the default.
- **What the agent does with an answer is up to that agent.** spoochie fences the
  remote text and tells the agent to read it as information. It cannot enforce that
  outside Claude Code.

## Where the boundary is

Honest version. The real boundary is your contact list: a Nostr key gets in only through
an invitation you made (with its 6-digit code) or a member list signed by the admin of a
group you joined, and even then every spoochie waits for your yes.

What's in place: text-only across machines (patch or branch name, never writes); the
human gate through Claude Code's permission dialog; sealed envelopes accepted only from
keys in your contacts; signed group member lists; the receiving-side guardian that holds anything asking the Claude to act;
per-message random fencing of remote text; downloaded files can't escape the spool
(`../` in name or id, tested) and neither can a thread id from an envelope (validated
on receipt and sanitised again on write); a sender's display name can never take over
an existing contact's entry; the binary the hook downloads is the one for the installed
plugin version and is checked against the release's `SHA256SUMS` before it runs; a
minimal envelope; config and session records at 0600 with `doctor` complaining
otherwise; both timeouts; no secrets in this repo.

What you should know:

- **A Nostr key enters your contact list only through your own invitation.** The
  invitation carries a one-time nonce; the newcomer's hello (a `hola` envelope) returns it
  and the key is bound to the id and name you wrote down when inviting, not to what the
  hello says. A contact that has a key never gets it replaced by a hello; the attempt is logged.
  `spoochie contacts` shows every key; `--forget-key` drops one so you can re-invite.
- **A new key goes out as a new invite, never as an announcement.** `spoochie rotate`
  makes both keys again and one invite per contact, each with its own code told by
  another channel. An announcement signed with the old key would not help when that key
  is stolen, which is when you rotate. The invite carries the old ed25519 key's signature
  over the new pair, so the contact's join updates the entry it had (name, trust, repos)
  and refuses an invite that claims to replace someone without it. Rotate refuses while a
  spoochie is open or you share a group: the other members pinned your old key, so you
  leave it and an admin invites you back.
- **Remote text enters your session as a turn.** The fence stops it from posing as a
  header or as spoochie's rules, and the guardian holds what asks you to act, but a
  persuasive message is still a persuasive message. Run Claude Code with normal
  permissions, not bypass, on machines that use spoochie.
- **A turn comes from the plugin, never as the person.** The plugin module
  (`hooks/register.ts`) submits each turn without `asUser`, so Claude Code frames it as
  "The spoochie plugin sent a message", not as something the person typed; a test checks
  it. What it skips is the hold Claude Code puts on a socket message in bypass mode, one
  click per turn. That is a choice made in 0.12.1: the watcher holds what asks to act,
  and the rest goes in without a click. Normal permissions still ask before each tool.
- **The invitation goes through the model.** `/spoochie:join <blob>` passes it as a
  prompt argument, so whatever is inside lands in that session's context and in its
  local transcript under `~/.claude/projects/`. That is why nothing secret is allowed
  in there: the invitation holds public keys and ids only.
- **The side Claude is read-only in practice, not by proof.** Its allowlist is Read,
  Grep, Glob, read-only git, `echo` and the spoochie subcommands; Edit, Write and the git
  commands that change history are denied. `allowedTools` cannot filter arguments, so
  a `PreToolUse` hook (the gatekeeper, `src/gatekeeper.ts`) reads every Bash line before it runs. It
  cuts the line at `|`, `&&`, `||` and `;` outside quotes and judges each command on its own: after a
  pipe only `head`, `tail`, `grep`, `wc`, `sort`, `uniq` and `cut` pass, each with an allowlist of
  its own flags, no file name, and for `grep` a single pattern. Globs, brace lists, `$`
  expansions (`$VAR`, `$'...'`, `$"..."`) and parentheses outside quotes stop the line. It denies a background `&`, `<`, any `>` other than `2>/dev/null`, `>/dev/null`
  and `2>&1`, substitutions, unknown programs, and the git flags that write
  (`--output`, `-o`, `-O`), read outside the repo (`--no-index`, `-C`, `--git-dir`, `--contents`,
  `-f`/`--file`) or run another program (`-c`, `--ext-diff`), abbreviated or not. In `auto` mode a Bash command
  outside the allowlist is decided by Claude Code's classifier, not by a person.
- **The guardian fails closed, and says why.** If Haiku gives no verdict (a 20 s timeout
  twice, `claude` not logged in, no quota, no `claude` on the daemon's PATH), the message is
  held as `unchecked` until you release it, and the daemon log names the reason. The
  dangerous messages are the ones that make the model think longest, so the clock runs out
  first on them. `spoochie config --guardian off` turns judging off, and with it the hold.
- **Every envelope carries the sender's version.** When the other side is on an older
  line, the newer daemon says so once in the thread, with the update command. Both
  machines on the same minor version are guaranteed to understand each other; across
  minors, the newer side keeps reading the older format.
- **Relays see metadata, not content.** Patches and screenshots travel encrypted over Nostr; a relay sees the recipient's key, the
  time and the size. Closing asks the relays to delete what was sent, and a relay may not
  honour it. The guardian sends each incoming message to Haiku.
- **The daemon's local socket has no auth.** Any process running as your user can ask it
  to inject text into your sessions. On a single-user machine that's the same boundary as
  your own processes; on a shared box it isn't.
