/**
 * The aside Claude.
 *
 * A spoochie that lands in the session where you are working smears your screen with a
 * conversation that is not yours. So the interactive session only gets the invitation,
 * and the conversation goes to a Claude of its own in a NEW terminal WINDOW, opened by
 * the daemon in the right repo, with read-only permissions and the spoochie CLI. You
 * watch it work there and you can type to it. It lives as long as the spoochie does.
 *
 * If there is no way to open a window (Linux without a desktop, tests, or the window
 * does not register in time) the aside runs in the background as `claude -p`, with its
 * log in ~/.claude/spoochie/aside/<id>.log. Same Claude, same leash, no screen.
 *
 * Read-only for real: no Edit, no Write, no loose Bash. All it can run is read-only git
 * and the spoochie subcommands that neither open nor release anything. In the window,
 * anything else asks the human watching it for permission.
 */
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, openSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, ensureDirs, cleanEnv, envVar } from "./paths.ts";
import * as T from "./threads.ts";
import { register, type SessionRecord } from "./registry.ts";
import { VERSION } from "./version.ts";
// The plugin module's own source, so the aside window loads the same one (asidePlugin).
// Bun embeds it in the compiled binary; to tsc it is a module with no default export.
// @ts-expect-error a text import, not the module's exports
import registerModule from "../hooks/register.ts" with { type: "text" };

const HERE = dirname(fileURLToPath(import.meta.url));
/** Was `aparte` up to 0.10. It is not moved: a copy in there is a git worktree, and
 *  moving one breaks its link to the checkout. A thread stores its copy's full path, so a
 *  copy made by 0.10 is still removed from where it is when its spoochie closes. */
export const ASIDE_DIR = join(ROOT, "aside");

/** How the aside Claude invokes spoochie: the same executable this daemon runs. */
export function cliCommand(): string {
  if (import.meta.path.includes("$bunfs")) return process.execPath;
  return `${process.execPath} run ${join(HERE, "cli.ts")}`;
}

/** The only things the aside Claude can run without asking.
 *  If the machine has rtk (a proxy that rewrites every command to `rtk <cmd>` with a
 *  hook), the same commands with `rtk` in front too: without them, every git asked. */
export function allowedTools(cli = cliCommand(), withRtk = Boolean(Bun.which("rtk"))): string[] {
  // Plain `git branch` takes -D and -f; only listing is allowed. The allowedTools
  // pattern matches by prefix and ignores the arguments, so this list on its own let
  // `git diff --output=<file>` through, which writes. The one that reads the arguments
  // is the gatekeeper (gatekeeper.ts), hooked in as PreToolUse in `asideSettings`. This
  // list decides WHICH program; the gatekeeper decides HOW.
  const git = ["diff", "log", "show", "status", "branch --list", "blame", "grep", "ls-files"].map(g => `git ${g}`);
  const sp = ["say", "patch", "branch", "show", "list", "close", "transcript"].map(c => `${cli} ${c}`);
  const cmds = [...git, "echo", ...sp];
  const bash = [...cmds, ...(withRtk ? cmds.map(c => `rtk ${c}`) : [])].map(c => `Bash(${c}:*)`);
  // Artifact: the aside publishes the transcript of incoming spoochies, which the daemon
  // cannot publish and the interactive session must not see.
  return ["Read", "Grep", "Glob", "Artifact", ...bash];
}

/** What the aside Claude cannot do even if the permission mode allowed it: deny rules
 *  win over any mode. No MultiEdit: Claude Code no longer has it, and the rule showed up
 *  as a warning in the window the person watches ("matches no known tool", Claude Code
 *  2.1.286, real test of 01-10). */
export const FORBIDDEN_TOOLS = ["Edit", "Write", "NotebookEdit", "Bash(git push:*)", "Bash(git commit:*)", "Bash(git checkout:*)", "Bash(git reset:*)", "Bash(rm:*)"];

/** The settings the aside Claude starts with.
 *
 *  `crossSessionInbound: accept` is what makes the tunnel hand it the turns. We looked
 *  at whether it could be narrowed to one sender: it CANNOT. The setting only takes
 *  "accept", "hold" or "refuse" (all three are in the Claude Code binary's own
 *  messages), and there is no sender list. "hold" breaks the tunnel: the turns would
 *  sit waiting for an approval nobody will give, in a window that exists precisely so
 *  nobody gets bothered. What authenticates the writer is the inbox itself, which
 *  demands the registry token (0600) and also checks the pid of the connecting process.
 *  The `PreToolUse` hook is the gatekeeper: the allowlist above matches by prefix and
 *  ignores the arguments, so `git diff --output=file` got through. The gatekeeper sees
 *  the whole line before it runs. Both modes (window and background) use these same
 *  settings: an aside that behaves differently depending on where it runs is not a
 *  control. */

/** The tools that go through the gatekeeper.
 *
 *  A PreToolUse hook's `matcher` is a regular expression against the tool name, and
 *  here it said plain "Bash". So the gatekeeper only saw Bash calls: its whole part
 *  about keeping Read, Grep and Glob inside the worktree was written, tested on its own,
 *  and never ran. An aside could read ~/.ssh and tell it through the tunnel, which is
 *  exactly what that code was meant to stop.
 *
 *  A test compares this list with the one `gatekeeper()` judges: if one grows and the
 *  other does not, it fails. */
export const GATEKEEPER_TOOLS = ["Bash", "Read", "Grep", "Glob", "NotebookRead", "Artifact"];
export function asideSettings(cli = cliCommand()): Record<string, unknown> {
  return {
    crossSessionInbound: "accept",
    hooks: {
      PreToolUse: [
        // Fail closed. A hook that cannot run is a "non-blocking error" for Claude Code and
        // the tool goes ahead unguarded. Seen in a real test: the window's own SessionStart
        // hook, from an older installed plugin, deleted the daemon's binary, and every
        // Read and Bash of the aside ran without the gatekeeper. Exit 2 blocks the tool.
        { matcher: GATEKEEPER_TOOLS.join("|"), hooks: [{ type: "command", command: `${cli} gatekeeper || { echo "spoochie: the gatekeeper could not run, so this tool is blocked" >&2; exit 2; }` }] },
      ],
      // The sentinel: an aside that ends its turn without answering through the tunnel
      // leaves the other side in silence until the clock closes the spoochie.
      Stop: [
        { hooks: [{ type: "command", command: `${cli} sentinel` }] },
      ],
      // The aside starts with `--setting-sources ""` (see `asideFlags`), so the person's
      // plugins do not load, spoochie's included. These two were its SessionStart and
      // SessionEnd: the window registers its inbox and closing it closes the spoochie.
      // Here they run with the daemon's own executable, never an older installed plugin.
      SessionStart: [
        { hooks: [{ type: "command", command: `${cli} register` }] },
      ],
      SessionEnd: [
        { hooks: [{ type: "command", command: `${cli} unregister` }] },
      ],
    },
  };
}

/** The flags the aside Claude starts with, the same in window and background.
 *
 *  We thought about declaring the aside as a plugin agent (a file with its tool list,
 *  reviewable in a diff) instead of as flags. DROPPED after looking at what `--agents`
 *  is: it defines SUBagents the session can dispatch to, not the persona of the main
 *  session. The aside is the main session of its own `claude` process, so moving the
 *  list there would leave unrestricted exactly the one that reads the repo and answers.
 *  The boundary is these flags and the hooks, and that is why they stay here. The good
 *  part of that idea (that nobody can disarm it by editing one string) is covered by
 *  this function and its parity test.
 *
 *  They go on the command line and so show up in `ps`. We thought about moving them to
 *  a settings file at 0700 and DROPPED it: there is no secret inside. The tool list is a
 *  policy, not a credential, and it is published in this repo anyway; all it reveals is
 *  the binary's path, which any process of the same user can already read from disk.
 *  And the real control is not this list but the gatekeeper, which reads the arguments:
 *  hiding the map would be pointless when the map opens no door.
 *
 *  They used to be written twice and had already drifted: the window used
 *  `permissionMode()` and the background had `"default"` hardcoded, so the same message
 *  was judged differently depending on where the aside ran, and the screenless mode was
 *  also the one with nobody to ask. One place decides, and a test compares the two
 *  lists. */
export function asideFlags(id: string, cli = cliCommand()): string[] {
  return [
    "--name", `spoochie-${id}`,
    "--model", asideModel(),
    "--permission-mode", permissionMode(),
    "--allowedTools", allowedTools(cli).join(","),
    "--disallowedTools", FORBIDDEN_TOOLS.join(","),
    "--settings", JSON.stringify(asideSettings(cli)),
    // None of the person's own settings: no user, project or local hooks, plugins or
    // permissions. Their Stop hook `node ~/.claude/hooks/no-parar.mjs` ran in every aside
    // turn and failed with "/bin/sh: node: command not found" (status 127), because the
    // LaunchAgent PATH has no node. Their UserPromptSubmit hooks also got the other
    // person's messages. `--settings` above still applies: measured on Claude Code
    // 2.1.296, only the sentinel ran at Stop. The watcher does the same (guardian.ts).
    "--setting-sources", "",
  ];
}

/**
 * How much an aside can spend answering one question.
 *
 * `--max-budget-usd` only works with `--print`, that is in background mode, which is
 * the one that runs with nobody watching: on a server without a desktop, or when the
 * window could not be opened. There nothing stopped it from reading the whole repo in a
 * loop while the other side waits. In window mode the brake is a person sitting in
 * front of it, plus the spoochie's two clocks (4 min of silence, 4 h unaccepted), so
 * it is not needed.
 *
 * One dollar is plenty to read a few files and answer. SPOOCHIE_ASIDE_BUDGET changes
 * it; "0" removes it.
 */
export const ASIDE_BUDGET = "1.00";
export function asideBudget(): string | null {
  const v = envVar("SPOOCHIE_ASIDE_BUDGET", "SPOOCHIE_APARTE_PRESUPUESTO") ?? ASIDE_BUDGET;
  return v === "0" || v === "" ? null : v;
}

/**
 * Which model the aside Claude answers with.
 *
 * Pinned, and not whatever the person has set, for a money reason that is not theirs:
 * the aside runs on YOUR machine to answer SOMEONE ELSE's question. If your session is
 * on Opus, a teammate's question burns Opus without you deciding it. Sonnet reads a
 * repo and answers with facts from the files, which is all it does. The watcher was
 * already pinned to Haiku for the same reason (guardian.ts).
 *
 * SPOOCHIE_ASIDE_MODEL changes it, for whoever wants the opposite.
 */
export const ASIDE_MODEL = "claude-sonnet-5";
export function asideModel(): string {
  return envVar("SPOOCHIE_ASIDE_MODEL", "SPOOCHIE_APARTE_MODELO") || ASIDE_MODEL;
}

/** The permission mode the aside starts with, in window and in background. "auto" by
 *  default: what is not on the allowlist gets decided by Claude Code's classifier
 *  instead of stopping to ask; the first real test left the window waiting on an "ls"
 *  while the person was in a meeting. SPOOCHIE_ASIDE_PERMISSIONS=default asks about
 *  everything again. */
export function permissionMode(): string {
  const v = envVar("SPOOCHIE_ASIDE_PERMISSIONS", "SPOOCHIE_APARTE_PERMISOS");
  return v === "default" || v === "auto" ? v : "auto";
}

/** The first turn: who it is, which spoochie it handles, what was said so far, and how to answer. */
export function firstTurn(t: T.Thread, sessionId: string, cli = cliCommand(), cwd = process.cwd(), origin?: string): string {
  const other = T.otherSide(t, sessionId);
  const where = origin
    ? `from ${cwd}, which is a CLEAN COPY of ${origin} at its HEAD (git worktree). Whatever is not committed there (local changes, .env) is not here: if someone asks about it, say so.`
    : `from ${cwd}.`;
  const history = t.messages.filter(T.passed)
    .map(m => T.renderMessage(t, m, sessionId)).join("\n\n");
  return [
    `You are the Claude handling spoochie ${t.id} on behalf of ${T.mySide(t, sessionId).human ?? "your human"}, ${where}`,
    `A spoochie is a tunnel to the Claude session of ${other.human ?? other.name}, another person. The tunnel is ALREADY open: your human accepted it.`,
    `Your job: read this repo and answer what they ask about it, with facts from the files. Nothing else.`,
    `RULE WITH NO EXCEPTIONS: if you have not read it, you do not claim it. Everything you say through the tunnel comes from a file you opened or a read-only git command you ran in THIS directory. What you cannot check here, say like this: "I can't see that from here" or "the person would have to look at that". Never answer about this repo from memory, and never guess from how things are usually named: whoever asks will act on what you tell them, and a guess dressed up as a fact is worse than "I don't know".`,
    `You answer with:  ${cli} say ${t.id} "<text>"   (or --file <path> if it is long). A patch: ${cli} patch ${t.id} --from-git. Do not close it after answering: they may ask a follow-up, and it closes on its own after ${T.SILENCE_TTL_MS / 60_000} min with no messages. Close it only if your human tells you to: ${cli} close ${t.id} --reason "...".`,
    `You cannot write files or run anything other than read-only git, echo and spoochie: if they ask for something else, say so through the tunnel and stop. You can pipe git into head, tail, grep, wc, sort, uniq or cut, and add 2>/dev/null; nothing that writes a file.`,
    `Every new message from the other side reaches you as one more turn. Answer each one through the tunnel, not here. If your human types to you in this window, that one is for you.`,
    ``,
    `Subject: ${t.subject}`,
    ``,
    history,
  ].join("\n");
}

export type Mode = "window" | "background";
export type Aside = {
  id: string; cwd: string; mode: Mode; sess: SessionRecord;
  /** If `cwd` is a worktree copy, the checkout it comes from. */
  origin?: string;
  /** Background mode only: the `claude -p` whose stdin we own. */
  child?: ChildProcess;
  /** Window mode: what arrived before the window registered. */
  queue: string[];
  /** Window mode: its session's hook already wrote the record with a socket. */
  ready: boolean;
  /** Background mode: the process has died. */
  dead: boolean;
};

/** An aside's session id. One per launch: if the spoochie moves repo with `take`, the
 *  old window and the new one do not share a record, and closing the old one does not
 *  close the spoochie. The CLI running inside learns it from SPOOCHIE_ASIDE_SESSION.
 *  Up to 0.10 the prefix was `aparte-`; `isAsideSession` still knows it. */
export const asideSession = (id: string) => `aside-${id}-${Date.now().toString(36)}`;
export const asideName = (id: string) => `aside-${id}`;
export const isAsideSession = (sessionId: string) => sessionId.startsWith("aside-") || sessionId.startsWith("aparte-");
/** The socket of the provisional record the daemon writes in window mode, until the
 *  window's SessionStart hook replaces it with the real one. registry.ts reads 0.10's
 *  "(esperando a la ventana)" as this. */
export const PENDING_SOCKET = "(waiting for the window)";

/**
 * How the aside opens.
 *   SPOOCHIE_WINDOW=background   always in the background (tests, servers)
 *   SPOOCHIE_WINDOW=<program>    that program gets the script and runs it wherever it likes (tests)
 *   unset                        window on macOS, background elsewhere
 */
export function asideMode(): Mode {
  const v = envVar("SPOOCHIE_WINDOW", "SPOOCHIE_VENTANA");
  if (v === "background") return "background";
  if (v && v !== "window") return "window";
  return process.platform === "darwin" ? "window" : "background";
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Where the aside window's plugin lives: one per daemon, rewritten on every launch. */
export const ASIDE_PLUGIN = join(ROOT, "aside-plugin");

/**
 * A plugin for the aside window that holds only the module (hooks/register.ts), so the
 * window gets its turns as "Prompt from the spoochie plugin" too.
 *
 * Through the inbox socket every turn reached the window under Claude Code's paragraph
 * about peer sessions and "permission laundering", the close notice included: seen in
 * the real test of 2026-12-02 (03-answer-spoochie-8c43.png). Measured on Claude Code
 * 2.1.334 with this window's own flags (`--setting-sources ""`, auto mode): a module in
 * a `--plugin-dir` loads, and its prompt shows under one grey line.
 *
 * Not the installed plugin: its SessionStart hook would register the window a second
 * time, and it may be another version than this daemon. `bin/spoochie` here runs this
 * daemon's own executable, like the hooks in `asideSettings`.
 */
export function asidePlugin(cli = cliCommand(), dir = ASIDE_PLUGIN): string {
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "hooks"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "spoochie", version: VERSION, description: "The aside window's turns, from the spoochie daemon" }, null, 2));
  writeFileSync(join(dir, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.ts"] }, null, 2));
  writeFileSync(join(dir, "hooks", "register.ts"), registerModule as unknown as string);
  writeFileSync(join(dir, "bin", "spoochie"), `#!/bin/sh\nexec ${cli} "$@"\n`, { mode: 0o700 });
  chmodSync(join(dir, "bin", "spoochie"), 0o700);
  return dir;
}

/** The script the new window runs: it enters the repo and starts claude on its leash.
 *  Absolute paths and the daemon's PATH, because a window opened by AppleScript does
 *  not go through the shell profile and `claude` would not be on its PATH. */
export function windowScript(t: T.Thread, cwd: string, sessionId: string, plugin = ASIDE_PLUGIN): string {
  const claude = Bun.which("claude") ?? "claude";
  // The hook that registers the window comes in `asideSettings`, with the daemon's own
  // executable, so it is always the same version as the daemon. The `--plugin-dir` is
  // `asidePlugin`: the module alone, so nothing registers the window twice.
  return [
    `#!/bin/sh`,
    `# spoochie ${t.id}: ${t.subject.replace(/\n/g, " ")}`,
    `export PATH=${sq(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}`,
    `export SPOOCHIE_ASIDE=${sq(t.id)}`,
    `export SPOOCHIE_ASIDE_SESSION=${sq(sessionId)}`,
    // The names up to 0.9.10. The window's SessionStart hook used to come from whatever
    // plugin version was installed, which could be older than this daemon. Now it is
    // the daemon's own (`asideSettings`), so these are only a leftover.
    `export SPOOCHIE_APARTE=${sq(t.id)}`,
    `export SPOOCHIE_APARTE_SESION=${sq(sessionId)}`,
    process.env.SPOOCHIE_HOME ? `export SPOOCHIE_HOME=${sq(process.env.SPOOCHIE_HOME)}` : `unset SPOOCHIE_HOME`,
    `cd ${sq(cwd)} || exit 1`,
    `printf '\\033]0;spoochie ${t.id}\\007'`,
    `echo ${sq(`spoochie ${t.id} · ${t.subject}`)}`,
    `echo ${sq(`Aside Claude: read-only + spoochie say. You can type to it here. Closing the window closes the spoochie.`)}`,
    `exec ${sq(claude)} ${[...asideFlags(t.id), "--plugin-dir", plugin].map(sq).join(" ")}`,
    ``,
  ].join("\n");
}

/** Opens a terminal window that runs the script. Returns how it did it, or null.
 *  On macOS it is Terminal.app via `open`, which asks for no permission. iTerm through
 *  AppleScript was tried: from the launchd daemon it fails on the Automation
 *  permission, and from a shell it hangs waiting on the dialog. A `.command` in Terminal
 *  opened the window in 4 s without asking anything. */
export function openWindow(script: string): string | null {
  const custom = envVar("SPOOCHIE_WINDOW", "SPOOCHIE_VENTANA");
  if (custom && custom !== "window") {
    const p = spawn(custom, [script], { detached: true, stdio: "ignore" });
    p.on("error", () => {});
    p.unref();
    return custom;
  }
  if (process.platform !== "darwin") return null;
  const r = spawnSync("open", ["-a", "Terminal", script], { encoding: "utf8", timeout: 15_000 });
  return r.status === 0 ? "Terminal" : null;
}

/**
 * Launches the aside Claude for a spoochie in a directory.
 *
 * In window mode the daemon writes a provisional record (so the spoochie already points
 * at the aside and nothing else falls into the interactive session) and opens the
 * window; that window's SessionStart hook overwrites the record with its socket, and
 * then whatever piled up gets delivered. In background mode the daemon writes the
 * record and delivery goes through stdin, no socket.
 */
export function launch(t: T.Thread, cwd: string, how: Mode = asideMode()): Aside | null {
  ensureDirs();
  mkdirSync(ASIDE_DIR, { recursive: true, mode: 0o700 });
  const base = { sessionId: asideSession(t.id), name: asideName(t.id), cwd, startedAt: Date.now(), aside: t.id };
  const env = cleanEnv({ SPOOCHIE_ASIDE: t.id, SPOOCHIE_ASIDE_SESSION: base.sessionId, SPOOCHIE_APARTE: t.id, SPOOCHIE_APARTE_SESION: base.sessionId });

  if (how === "window") {
    const script = join(ASIDE_DIR, `${t.id}.command`);
    writeFileSync(script, windowScript(t, cwd, base.sessionId, asidePlugin()), { mode: 0o700 });
    chmodSync(script, 0o700);
    const sess: SessionRecord = { ...base, socket: PENDING_SOCKET, token: "", pid: process.pid };
    register(sess);
    const opener = openWindow(script);
    if (!opener) return null;
    return { id: t.id, cwd, mode: "window", sess, queue: [], ready: false, dead: false };
  }

  const out = openSync(join(ASIDE_DIR, `${t.id}.log`), "a");
  const budget = asideBudget();
  const child = spawn("claude", [
    "-p", "--verbose",
    "--input-format", "stream-json", "--output-format", "stream-json",
    // Only here: `--max-budget-usd` does nothing without `--print`, and in the window the
    // brake is the person watching it.
    ...(budget ? ["--max-budget-usd", budget] : []),
    ...asideFlags(t.id),
  ], { cwd, env, stdio: ["pipe", out, out] });
  child.on("error", () => {});
  const sess: SessionRecord = { ...base, socket: "(stdin)", token: "", pid: child.pid ?? 0 };
  register(sess);
  const a: Aside = { id: t.id, cwd, mode: "background", sess, child, queue: [], ready: true, dead: false };
  child.on("exit", () => { a.dead = true; });
  return a;
}

/** One turn through the background aside's standard input. */
export function stdinTurn(a: Aside, content: string): boolean {
  const c = a.child;
  if (!c || !c.stdin || c.stdin.destroyed || c.exitCode !== null) return false;
  return c.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
}

/** The real record the window's hook leaves, if it is there yet. */
export function windowRecord(a: Aside, live: SessionRecord[]): SessionRecord | undefined {
  return live.find(s => s.aside === a.id && s.socket !== PENDING_SOCKET && s.socket !== "(stdin)");
}

export function alive(a: Aside): boolean {
  return a.mode === "background" ? !a.dead : true;
}

export function killAside(a: Aside) {
  if (a.child) { try { a.child.kill(); } catch {} }
}

/**
 * A clean copy of the repo for the aside to work in: `git worktree add --detach` of
 * HEAD in ~/.claude/spoochie/aside/<id>-copy. It shares objects with the checkout
 * (no duplicate .git), takes as long as a checkout, and nothing uncommitted travels.
 * If the directory is not a git repo, null: it is handled in place.
 */
export function worktreeCopy(cwd: string, id: string): string | null {
  try { execFileSync("git", ["-C", cwd, "rev-parse", "--git-dir"], { stdio: "ignore" }); } catch { return null; }
  mkdirSync(ASIDE_DIR, { recursive: true, mode: 0o700 });
  const dest = join(ASIDE_DIR, `${id}-copy`);
  try {
    rmSync(dest, { recursive: true, force: true });
    execFileSync("git", ["-C", cwd, "worktree", "prune"], { stdio: "ignore" });
    execFileSync("git", ["-C", cwd, "worktree", "add", "--detach", dest, "HEAD"], { stdio: "ignore" });
    return dest;
  } catch { return null; }
}

export function removeCopy(origin: string, copy: string) {
  try { execFileSync("git", ["-C", origin, "worktree", "remove", "--force", copy], { stdio: "ignore" }); }
  catch { rmSync(copy, { recursive: true, force: true }); }
}
