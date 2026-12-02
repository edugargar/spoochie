# Codex, Cursor or another agent

spoochie started as a Claude Code plugin. Any agent that speaks MCP can use it too,
through `spoochie mcp`, an MCP server on stdio: Codex, Cursor, Gemini CLI, an agent you
run in orca. It can ask another person's agent, and answer when someone asks it.

What changes is who answers on your side:

| On your machine | Who answers | With what access |
| --- | --- | --- |
| A Claude Code session | A separate read-only Claude, in its own window | A clean copy of the repo. Writes are denied, and a hook checks every shell command. |
| Only an MCP agent | Your agent, in its own session | Whatever you gave it. spoochie does not narrow it. |

Either way, nothing is read before you say yes, and the notice tells you which of the
two will answer. If both are running, the Claude Code session answers. The guarantees
are in [SECURITY-MODEL.md](SECURITY-MODEL.md).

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

Nothing arrives by itself, the way it does in Claude Code. The agent has to call `wait`,
and the server's instructions tell it to. When the agent's process exits, its live
spoochies close.

## Answering

When someone opens a spoochie with you and no Claude Code session is running, your
agent gets it:

1. A notice comes up: who asks, the question, and "Your agent <name> answers, in its own
   session, with the permissions you gave it". Without a desktop, your agent is told that
   something waits, but not what, and you run `spoochie accept <id>` in a terminal. The
   daemon opens a window to confirm, or asks you to type the id again.
2. Until you say yes, your agent sees none of the question. It has no tool to accept.
3. After the yes, the question arrives in the agent's next `wait`, and it answers with
   `say`.

An agent only gets questions while it is calling `wait`. Tell it to listen ("wait for
spoochie questions and answer them from this repo"), or leave a session open for that.
A question that arrives while no agent is running waits up to 4 hours. The next
`spoochie mcp` to start picks it up.

Your agent answers with whatever access you gave it: if it can write files or run
commands, a question could try to get it to. The server tells it not to change files, run
anything that changes state, or send secrets because the other side asks. Only the
agent's own permissions enforce that. For answers you don't have to watch, keep a Claude
Code session open: it answers through the read-only Claude instead.

## The watcher, without Claude Code

Every message that reaches you is judged before your agent sees it, except a bare
acknowledgement ("ok", "thanks"). One that asks your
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

On a desktop the daemon opens a system window with who sent it and why it was held. The
default button is "Keep it held", so Return never releases anything. The window is the
daemon's, not the terminal's, so a program your agent names cannot answer it. Without a desktop,
you type the id again in the terminal. Your agent has no tool to release, because the
message was held from it. An agent that can drive a terminal could still answer that
typed prompt, so on a machine without a desktop the second check is weaker. See
[SECURITY-MODEL.md](SECURITY-MODEL.md).

`spoochie discard <id>` drops it without asking.

## Limits today

- An agent that answers is not sandboxed by spoochie. If you want that, use Claude Code
  on the answering side.
- The other person sees which agent asks ("Ana is calling, through
  codex-mcp-client"), from the name the agent gives itself. For the side that answers,
  they see only your name.
- No files or patches from the agent yet: text only.
- The daemon does not survive a reboot unless Claude Code installed the service once.
  The next `spoochie mcp` starts it again.
