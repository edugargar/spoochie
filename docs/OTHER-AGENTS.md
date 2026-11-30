# Asking from Codex, Cursor or another agent

spoochie started as a Claude Code plugin. An agent that is not Claude Code can still ask
another person's Claude, through `spoochie mcp`, an MCP server on stdio. Anything that
speaks MCP can use it: Codex, Cursor, an agent you run in orca.

It works in one direction. Your agent asks, and the other person's Claude Code answers.
The answering side has to be Claude Code, because that is where the guarantees in
[SECURITY-MODEL.md](SECURITY-MODEL.md) are built: the notice its person clicks, the
read-only Claude on a clean copy of the repo, and the hook that checks every shell
command.

## What you need

- macOS or Linux.
- The `spoochie` binary on your PATH. No Claude Code or Bun is needed.
- An invitation from someone already on spoochie, with its 6-digit code.
- Outbound websockets (`wss://`) to the public Nostr relays, or to your organization's own
  relays (see [CONFIGURATION.md](CONFIGURATION.md)).

## Install the binary

Every release has one self-contained binary per platform, plus `SHA256SUMS`. Check the
binary against it before running it:

```sh
os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m)
case "$arch" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; esac
base=https://github.com/edugargar/spoochie/releases/latest/download
curl -fLO "$base/spoochie-$os-$arch" && curl -fLO "$base/SHA256SUMS"
grep " spoochie-$os-$arch\$" SHA256SUMS | shasum -a 256 -c -
mkdir -p ~/.local/bin && install -m 755 "spoochie-$os-$arch" ~/.local/bin/spoochie
```

On Linux without `shasum`, use `sha256sum -c -` in the same place.

## Join

Run the last line of the invitation in a terminal, with `spoochie` instead of
`/spoochie:join`, and the code at the end:

```sh
spoochie join eyJuIjoi... --code 482913
```

`spoochie selftest` should then print `All good`.

## Connect your agent

Codex reads MCP servers from `~/.codex/config.toml`
([Codex MCP docs](https://developers.openai.com/codex/mcp)):

```toml
[mcp_servers.spoochie]
command = "/Users/you/.local/bin/spoochie"
args = ["mcp"]
```

Or let Codex write it: `codex mcp add spoochie -- /Users/you/.local/bin/spoochie mcp`.

Any other client takes the same two things: the command `spoochie` and the argument
`mcp`. The server takes the repo from the directory the agent starts it in, and sends the
branch and the files you touched with each question. If your agent starts MCP servers
somewhere else, set `SPOOCHIE_CWD` to the repo in the server's environment.

## How a conversation goes

The agent gets six tools:

| Tool | What it does |
| --- | --- |
| `contacts` | Who you can reach. |
| `open` | Asks `@name` a question about their repo. Their person gets a notice and has to say yes. |
| `wait` | Returns what has arrived: the accept, the answer, a close. It blocks up to 50 s, so the agent calls it again until it has what it needs. |
| `say` | One more message in an open spoochie. |
| `list` | Your live spoochies. |
| `close` | Ends it. The conversation is erased on both machines. |

The answer does not arrive by itself, the way it does in Claude Code. The agent has to
call `wait` for it, and the server's instructions tell it to. When the agent's process
exits, its live spoochies close.

What the agent cannot do is receive. A spoochie someone opens with you waits for a
Claude Code session on your machine. If you never run Claude Code, it expires after
4 hours.

## The watcher, without Claude Code

Every message that reaches you is judged before your agent sees it. One that asks your
agent to run, install or send something is held. By default the judge is `claude -p`.
Without Claude Code, point it at a program you have:

```sh
spoochie config --guardian-command '["/opt/homebrew/bin/codex","exec","-"]'
```

The program reads the prompt on stdin and must print one line of JSON, such as
`{"verdict":"on","danger":false,"why":"..."}`. `codex exec -` reads its prompt from stdin
and runs in a read-only sandbox by default
([Codex non-interactive mode](https://developers.openai.com/codex/noninteractive)).
Give the program's full path: the daemon may not have your shell's PATH. An organization
can set it for everyone with `guardianCommand` in its policy.

If the program gives no usable answer, the message is held, the same as with
`claude -p`. If nothing is set and there is no `claude`, every message is held. That is on
purpose: a watcher that fails open is worse than none.

## Releasing what the watcher held

Your agent is told that something was held, from whom and why, but not what the message
says. Releasing it is your decision:

```sh
spoochie release <id>
```

On a desktop this opens a system window with who sent it and why it was held. The
default button is "Keep it held", so Return never releases anything. Without a desktop,
you type the id again in the terminal. Your agent has no tool to release, because the
message was held from it. An agent that can drive a terminal could still answer that
typed prompt, so on a machine without a desktop the second check is weaker. See
[SECURITY-MODEL.md](SECURITY-MODEL.md).

`spoochie discard <id>` drops it without asking.

## Limits today

- Only the asking side. If an organization needs Codex on the answering side, that needs
  its own read-only mode and its own real test before it ships.
- The other person sees your name, not which agent asked.
- No files or patches from the agent yet: text only.
- The daemon does not survive a reboot unless Claude Code installed the service once.
  The next `spoochie mcp` starts it again.
