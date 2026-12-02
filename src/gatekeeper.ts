/**
 * The gatekeeper: judges every Bash call of the aside Claude by reading the real arguments.
 *
 * Why it exists. `--allowedTools` matches by prefix and ignores what comes after, so
 * `Bash(git diff:*)` lets `git diff --output=file` through, which writes. The comment on
 * `allowedTools` admitted it as an accepted cost. A `PreToolUse` hook gets the whole
 * line before it runs and can say no, which is the only way to turn that assumption
 * into a control.
 *
 * The rule is an allowlist, in this order: no shell metacharacter outside quotes, a
 * known head (git, the spoochie CLI, or rtk in front of either), a read-only
 * subcommand, and no flag that writes, reads outside the repo or runs another program.
 * Whatever is not understood does not pass.
 *
 * A message's text may carry `;` or `&&`: they sit inside quotes and the scanner
 * respects quotes, because the shell respects them too. What is never allowed, not even
 * inside double quotes, is what the shell expands anyway: `$(...)` and backticks.
 */

import { resolve, relative, isAbsolute } from "node:path";
import { transcriptPath } from "./transcript.ts";
import { envVar } from "./paths.ts";

/** The tools that open a file by its path. `aside.ts` hooks these plus Bash and
 *  Artifact, and a test compares the two lists: a name in one and not the other is code
 *  that gets written and never runs, which is what happened. */
export const FILE_READERS = ["Read", "Grep", "Glob", "NotebookRead"];

export type Verdict = { ok: true } | { ok: false; reason: string };

/** Whether a path falls inside the aside's directory. `..` and outside absolutes do not. */
export function inside(base: string, path: string): boolean {
  if (!base) return true;
  // The shell expands the tilde, not us: `resolve("/repo", "~/x")` would give
  // "/repo/~/x", which looks inside and is not. No repo is called "~".
  if (path.startsWith("~")) return false;
  const r = relative(resolve(base), resolve(base, path));
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/** The spoochie CLI flags that open a file from disk and send it through the tunnel.
 *  `spoochie say v1 --file ~/.ssh/id_rsa` was a line the allowlist approved whole: the
 *  subcommand is `say`, which is allowed. */
const SP_FILE_FLAGS = ["--file", "--files", "--diff-file"];

/** Git subcommands that only read. `branch` gets its own check: bare, it takes -D and -f. */
const GIT_READ = new Set(["diff", "log", "show", "status", "blame", "grep", "ls-files", "branch"]);

/** Git flags that write, read outside the repo or run another program. */
const GIT_BAD_FLAGS: Record<string, string> = {
  "-o": "writes the output to a file",
  "--output": "writes the output to a file",
  "--output-directory": "writes the output to a directory",
  "--no-index": "compares files outside the repo",
  "--ext-diff": "runs whatever external diff the config names",
  "--textconv": "runs whatever filter the config names",
  "-O": "opens the files in the pager, which runs a program",
  "--open-files-in-pager": "opens the files in the pager, which runs a program",
  "--contents": "reads a file from anywhere as the version to blame",
  "-f": "reads the patterns from a file",
  "--file": "reads the patterns from a file",
};

/** Git takes any unambiguous prefix of a long option: `--outp` is `--output`. */
const badLongPrefix = (n: string) => n.startsWith("--") && n.length > 3
  ? Object.keys(GIT_BAD_FLAGS).find(b => b.startsWith("--") && b !== n && b.startsWith(n)) : undefined;

/** Git global options (the ones before the subcommand) that change where it looks or
 *  that run something. `-C` is the one that takes git out of the aside's worktree. */
const GIT_BAD_GLOBALS: Record<string, string> = {
  "-c": "injects config, and git config runs programs",
  "--config-env": "injects config from the environment",
  "-C": "takes git out of the aside's directory",
  "--git-dir": "points at another repository",
  "--work-tree": "points at another working tree",
  "--exec-path": "changes where git's binaries come from",
  "--upload-pack": "runs whatever program it is given",
  "--receive-pack": "runs whatever program it is given",
  "--namespace": "changes the refs namespace",
};

/** `git branch` only to list: everything else deletes, moves or forces. */
const GIT_BRANCH_FLAGS = new Set(["--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--contains", "--no-contains", "--points-at", "--format", "--sort", "--merged", "--no-merged", "--color", "--no-color", "--column", "--no-column"]);

/** What the aside may ask of its own CLI. */
const SP_SUBCOMMANDS = new Set(["say", "patch", "branch", "show", "list", "close", "transcript"]);

type Scan = { words: string[]; problem?: string };

/**
 * Splits the line into words the way the shell would, and stops as soon as it sees
 * something that chains, redirects or substitutes. Returns the words already unquoted,
 * which is what the program would receive.
 */
export function scan(cmd: string): Scan {
  const words: string[] = [];
  let cur = "", open = false;
  let mode: "free" | "single" | "double" = "free";
  const stop = (problem: string): Scan => ({ words, problem });

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], next = cmd[i + 1];

    if (mode === "single") {
      if (c === "'") { mode = "free"; continue; }
      cur += c; continue;
    }

    if (mode === "double") {
      if (c === '"') { mode = "free"; continue; }
      if (c === "\\" && next !== undefined) { cur += next; i++; continue; }
      if (c === "`") return stop("a backtick inside double quotes");
      if (c === "$" && next === "(") return stop("a $(...) substitution inside double quotes");
      // `"${X:---output=/tmp/x}"` is one word the shell writes. `$5` is an empty
      // positional, so "it costs $5" still passes.
      if (c === "$" && next !== undefined && /[A-Za-z_{@*#?$!-]/.test(next)) return stop("a $ expansion inside double quotes, which the shell replaces with text it chooses");
      cur += c; continue;
    }

    if (c === "$" && next !== undefined && !/\s/.test(next)) {
      return stop(next === "'" || next === '"'
        ? `a $${next}...${next} quote, which the shell rewrites into something else`
        : "a $ expansion outside quotes, which the shell replaces with text it chooses");
    }
    if (c === "*" || c === "?" || c === "[") return stop(`the glob ${JSON.stringify(c)} outside quotes, which the shell turns into file names; quote it`);
    if (c === "(" || c === ")") return stop(`the parenthesis ${JSON.stringify(c)} outside quotes, a subshell in bash and a glob qualifier that runs code in zsh`);
    if (c === "{") {
      const end = cmd.indexOf("}", i);
      const inner = end < 0 ? "" : cmd.slice(i + 1, end);
      if (inner.includes(",") || inner.includes("..")) return stop("a brace expansion outside quotes, which the shell turns into several words");
    }
    if (c === "\\") {
      if (next === undefined) return stop("a trailing backslash");
      cur += next; i++; open = true; continue;
    }
    if (c === "'") { mode = "single"; open = true; continue; }
    if (c === '"') { mode = "double"; open = true; continue; }
    if (c === "`") return stop("a backtick");
    if (c === "$" && next === "(") return stop("a $(...) substitution");
    if (c === ";" || c === "&" || c === "|" || c === ">" || c === "<" || c === "\n") return stop(`the metacharacter ${JSON.stringify(c)} outside quotes`);
    if (c === " " || c === "\t") { if (open) { words.push(cur); cur = ""; open = false; } continue; }
    cur += c; open = true;
  }

  if (mode !== "free") return stop("unclosed quotes");
  if (open) words.push(cur);
  return { words };
}

/** A flag's name without its value: `--output=x` is `--output`. */
const flagName = (p: string) => p.startsWith("--") && p.includes("=") ? p.slice(0, p.indexOf("=")) : p;

function judgeGit(rest: string[]): Verdict {
  // Global options before the subcommand.
  let i = 0;
  while (i < rest.length && rest[i].startsWith("-")) {
    const n = flagName(rest[i]);
    const why = GIT_BAD_GLOBALS[n];
    if (why) return { ok: false, reason: `\`git ${n}\` ${why}` };
    // An unknown global before the subcommand is not guessed at.
    if (n !== "--no-pager" && n !== "-P" && n !== "--literal-pathspecs" && n !== "--no-replace-objects") {
      return { ok: false, reason: `I don't recognize the global option \`git ${n}\`` };
    }
    i++;
  }

  const sub = rest[i];
  if (!sub) return { ok: false, reason: "git without a subcommand" };
  if (!GIT_READ.has(sub)) return { ok: false, reason: `\`git ${sub}\` is not one of the read-only subcommands` };

  const args = rest.slice(i + 1);
  for (const a of args) {
    const n = flagName(a);
    const why = GIT_BAD_FLAGS[n];
    if (why) return { ok: false, reason: `\`${n}\` ${why}` };
    const prefix = badLongPrefix(n);
    if (prefix) return { ok: false, reason: `\`${n}\` is git's short form of \`${prefix}\`, which ${GIT_BAD_FLAGS[prefix]}` };
    // Short flags glue together and to their value: `-O'sh -c id'`, `-iOsh`, `-ffile`.
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 2 && !/^-\d+$/.test(a)) {
      for (const letter of ["O", "o", "f"]) {
        if (a.slice(1).includes(letter)) return { ok: false, reason: `\`${a}\` carries \`-${letter}\`, which ${GIT_BAD_FLAGS["-" + letter]}` };
      }
    }
  }

  if (sub === "branch") {
    const flags = args.filter(a => a.startsWith("-"));
    if (!flags.some(a => flagName(a) === "--list")) return { ok: false, reason: "`git branch` only with `--list`: bare, it takes -D and -f" };
    for (const a of flags) {
      if (!GIT_BRANCH_FLAGS.has(flagName(a))) return { ok: false, reason: `\`git branch ${flagName(a)}\` does more than list` };
    }
  }

  return { ok: true };
}

function judgeSpoochie(rest: string[], cwd: string): Verdict {
  const sub = rest[0];
  if (!sub) return { ok: false, reason: "spoochie without a subcommand" };
  if (!SP_SUBCOMMANDS.has(sub)) return { ok: false, reason: `\`spoochie ${sub}\` is not one the aside may run` };

  for (let i = 1; i < rest.length; i++) {
    const n = flagName(rest[i]);
    if (!SP_FILE_FLAGS.includes(n)) continue;
    const value = rest[i].includes("=") ? rest[i].slice(rest[i].indexOf("=") + 1) : rest[i + 1];
    if (!value || value === "-") continue;
    for (const path of value.split(",").map(x => x.trim()).filter(Boolean)) {
      if (!inside(cwd, path)) return { ok: false, reason: `\`${n} ${path}\` sends a file from outside this repo through the tunnel` };
    }
  }
  return { ok: true };
}

/** Redirections that write nowhere: they only silence or merge output. Any other `>`
 *  writes a file and does not pass. */
const HARMLESS_REDIRECTS = ["2>/dev/null", ">/dev/null", "1>/dev/null", "&>/dev/null", "2>&1", "1>&2", ">&2"];

type Piece = { text: string; piped: boolean };

/**
 * Cuts a line into the commands it chains, outside quotes: `|` feeds the next command,
 * `&&`, `||` and `;` run one after the other. Each piece is then judged on its own, so
 * `git log ... | head -300` is a read-only git and a head, not a forbidden line. On
 * 2026-12-01 the aside answering a question about a quarter of commits was refused
 * `git log | head` and `2>/dev/null`, and answered with less than it could read.
 *
 * What still stops the whole line: a background `&`, input from a file with `<`, a
 * newline, and any `>` that writes somewhere. Substitutions are left to `scan`, which
 * sees every piece.
 */
export function pieces(cmd: string): { pieces: Piece[]; problem?: string } {
  const out: Piece[] = [];
  let cur = "", mode: "free" | "single" | "double" = "free", piped = false;
  const cut = (nextPiped: boolean) => { out.push({ text: cur.trim(), piped }); cur = ""; piped = nextPiped; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], next = cmd[i + 1];
    if (mode === "single") { if (c === "'") mode = "free"; cur += c; continue; }
    if (mode === "double") {
      if (c === "\\" && next !== undefined) { cur += c + next; i++; continue; }
      if (c === '"') mode = "free";
      cur += c; continue;
    }
    if (c === "\\" && next !== undefined) { cur += c + next; i++; continue; }
    if (c === "'") { mode = "single"; cur += c; continue; }
    if (c === '"') { mode = "double"; cur += c; continue; }
    // A redirection is a word of its own: `x2>/dev/null` is an argument, not this.
    if (cur === "" || /\s$/.test(cur)) {
      const r = HARMLESS_REDIRECTS.find(r => cmd.startsWith(r, i) && (i + r.length === cmd.length || /[\s;|&]/.test(cmd[i + r.length])));
      if (r) { i += r.length - 1; continue; }
    }
    if (c === "|" && next === "|") { cut(false); i++; continue; }
    if (c === "&" && next === "&") { cut(false); i++; continue; }
    if (c === "|") { cut(true); continue; }
    if (c === ";") { cut(false); continue; }
    if (c === "&") return { pieces: out, problem: `the metacharacter "&" outside quotes, which sends a command to the background` };
    if (c === ">") return { pieces: out, problem: `the metacharacter ">" outside quotes, which writes a file` };
    if (c === "<") return { pieces: out, problem: `the metacharacter "<" outside quotes, which reads a file into the command` };
    if (c === "\n") return { pieces: out, problem: "a newline outside quotes" };
    cur += c;
  }
  if (mode !== "free") return { pieces: out, problem: "unclosed quotes" };
  cut(false);
  if (out.some(p => !p.text)) return { pieces: out, problem: "an empty command between two separators" };
  return { pieces: out };
}

/** How a filter's flag behaves: 0 takes no value, 1 takes one (glued, after `=` or as
 *  the next word), "opt" takes one only after `=`. */
type Arity = 0 | 1 | "opt";
type FilterSpec = { short: Record<string, 0 | 1>; long: Record<string, Arity>; pattern?: boolean; numeric?: boolean };

/**
 * What may read the output of a command through a pipe: filters that only print, each
 * with every flag it may take. A flag that is not listed does not pass, and none of them
 * takes a file name. Until 2026-12-02 this was a list of bad flags plus a list of flags
 * that "take a value", which was wrong for `grep -n` or `uniq -c`: the word after them
 * counted as their value, so `grep -n . ~/.ssh/id_rsa` printed the key.
 */
const FILTERS: Record<string, FilterSpec> = {
  head: { numeric: true, short: { n: 1, c: 1, q: 0, v: 0 }, long: { "--lines": 1, "--bytes": 1, "--quiet": 0, "--silent": 0, "--verbose": 0 } },
  tail: { numeric: true, short: { n: 1, c: 1, q: 0, v: 0, r: 0 }, long: { "--lines": 1, "--bytes": 1, "--quiet": 0, "--silent": 0, "--verbose": 0 } },
  wc: { short: { l: 0, w: 0, c: 0, m: 0, L: 0 }, long: { "--lines": 0, "--words": 0, "--bytes": 0, "--chars": 0, "--max-line-length": 0 } },
  sort: {
    short: { r: 0, n: 0, u: 0, f: 0, b: 0, h: 0, V: 0, s: 0, g: 0, M: 0, d: 0, i: 0, R: 0, k: 1, t: 1 },
    long: { "--reverse": 0, "--numeric-sort": 0, "--unique": 0, "--ignore-case": 0, "--ignore-leading-blanks": 0, "--human-numeric-sort": 0, "--version-sort": 0, "--stable": 0, "--general-numeric-sort": 0, "--month-sort": 0, "--dictionary-order": 0, "--random-sort": 0, "--key": 1, "--field-separator": 1 },
  },
  uniq: { short: { c: 0, d: 0, u: 0, i: 0, D: 0, f: 1, s: 1, w: 1 }, long: { "--count": 0, "--repeated": 0, "--unique": 0, "--ignore-case": 0, "--all-repeated": "opt", "--skip-fields": 1, "--skip-chars": 1, "--check-chars": 1 } },
  cut: { short: { s: 0, n: 0, d: 1, f: 1, c: 1, b: 1 }, long: { "--only-delimited": 0, "--complement": 0, "--delimiter": 1, "--fields": 1, "--characters": 1, "--bytes": 1, "--output-delimiter": 1 } },
  grep: {
    pattern: true,
    short: { i: 0, v: 0, n: 0, c: 0, o: 0, w: 0, x: 0, E: 0, F: 0, G: 0, h: 0, H: 0, q: 0, s: 0, a: 0, l: 0, L: 0, y: 0, e: 1, m: 1, A: 1, B: 1, C: 1 },
    long: { "--ignore-case": 0, "--invert-match": 0, "--line-number": 0, "--count": 0, "--only-matching": 0, "--word-regexp": 0, "--line-regexp": 0, "--extended-regexp": 0, "--fixed-strings": 0, "--basic-regexp": 0, "--no-filename": 0, "--with-filename": 0, "--quiet": 0, "--silent": 0, "--no-messages": 0, "--text": 0, "--color": "opt", "--colour": "opt", "--regexp": 1, "--max-count": 1, "--after-context": 1, "--before-context": 1, "--context": 1 },
  },
};

function judgeFilter(words: string[]): Verdict {
  const [name, ...args] = words;
  const f = FILTERS[name];
  if (!f) return { ok: false, reason: `\`${name}\` after a pipe is not one of the filters that only print (${Object.keys(FILTERS).join(", ")})` };
  const unknown = (flag: string): Verdict => ({ ok: false, reason: `\`${name} ${flag}\` is not one this filter takes after a pipe` });
  let positionals = 0, patternGiven = false, options = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (options && a === "--") { options = false; continue; }
    if (options && a.startsWith("--")) {
      const n = flagName(a);
      const arity = f.long[n];
      if (arity === undefined) return unknown(n);
      if (arity === 0 && a.includes("=")) return unknown(a);
      if (arity === 1 && !a.includes("=")) i++;
      if (n === "--regexp") patternGiven = true;
      continue;
    }
    if (options && a.startsWith("-") && a !== "-") {
      if (f.numeric && /^-\d+$/.test(a)) continue;
      // Short flags glue together and to their value: `-in`, `-n5`, `-d,`, `-k2`.
      for (let j = 1; j < a.length; j++) {
        const arity = f.short[a[j]];
        if (arity === undefined) return unknown(`-${a[j]}`);
        if (arity === 1) {
          if (j === a.length - 1) i++;
          if (a[j] === "e") patternGiven = true;
          break;
        }
      }
      continue;
    }
    if (a === "-") continue;
    positionals++;
  }
  const allowed = f.pattern && !patternGiven ? 1 : 0;
  if (positionals > allowed) return { ok: false, reason: `\`${name}\` with a file name reads a file, not the output in front of it` };
  return { ok: true };
}

/**
 * The verdict on one Bash line. `cli` is how the spoochie CLI is invoked on this
 * machine, which may be one word (compiled binary) or three (`bun run cli.ts`).
 */
export function judgeBash(cmd: string, cli: string, cwd = ""): Verdict {
  const split = pieces(cmd);
  if (split.problem) return { ok: false, reason: `the line has ${split.problem}` };
  for (const p of split.pieces) {
    const v = p.piped ? judgeFilterLine(p.text) : judgeOne(p.text, cli, cwd);
    if (!v.ok) return v;
  }
  return { ok: true };
}

function judgeFilterLine(cmd: string): Verdict {
  const { words, problem } = scan(cmd);
  if (problem) return { ok: false, reason: `the line has ${problem}` };
  return judgeFilter(words[0] === "rtk" ? words.slice(1) : words);
}

function judgeOne(cmd: string, cli: string, cwd: string): Verdict {
  const { words, problem } = scan(cmd);
  if (problem) return { ok: false, reason: `the line has ${problem}` };
  if (!words.length) return { ok: false, reason: "an empty line" };

  const cliHead = scan(cli).words;
  let p = words;

  // rtk in front: the proxy rewrites the command, what comes after is what matters.
  if (p[0] === "rtk") p = p.slice(1);
  if (!p.length) return { ok: false, reason: "rtk with no command after it" };

  if (cliHead.length && p.length >= cliHead.length && cliHead.every((w, n) => p[n] === w)) {
    return judgeSpoochie(p.slice(cliHead.length), cwd);
  }
  if (p[0] === "git") return judgeGit(p.slice(1));
  // `echo` prints the words in front of it and nothing else: the line was already refused
  // above for a redirect, a glob or any `$` or backtick, quoted or not. The aside uses it
  // to separate the output of two git commands, and refusing it put a red "hook error" in
  // the window for nothing (Javi's real spoochie, 2026-12-02).
  if (p[0] === "echo") return { ok: true };

  return { ok: false, reason: `\`${p[0]}\` is not something the aside may run (read-only git, echo and spoochie)` };
}

/** What the hook writes to its standard output. */
export type Decision = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "allow" | "deny";
    permissionDecisionReason: string;
  };
};

const decision = (permissionDecision: "allow" | "deny", permissionDecisionReason: string): Decision =>
  ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason } });

/**
 * The whole hook, from Claude Code's input to the verdict. Whatever is not Bash passes
 * without comment: the allowlist and the hard denies take care of that.
 */
export function gatekeeper(input: unknown, cli: string): Decision {
  const e = input as { tool_name?: string; cwd?: string; tool_input?: Record<string, unknown> } | null;
  if (!e || typeof e !== "object") return decision("deny", "spoochie: I don't understand the hook input");
  const cwd = typeof e.cwd === "string" ? e.cwd : "";

  // Reading outside the aside's directory. The aside works on a clean copy of the repo;
  // its tool list has Read, Grep and Glob unrestricted, so it could read ~/.ssh or
  // another project's .env and tell it through the tunnel.
  if (FILE_READERS.includes(e.tool_name ?? "")) {
    for (const field of ["file_path", "path", "notebook_path"]) {
      const v = e.tool_input?.[field];
      if (typeof v === "string" && v && !inside(cwd, v)) {
        return decision("deny", `spoochie: ${v} is outside the repo this spoochie handles. This Claude only reads what is here; if you need something from outside, ask for it through the tunnel and let the person look.`);
      }
    }
    return decision("allow", "");
  }

  // Artifact publishes whatever you give it on claude.ai, so it is the aside's only
  // tool that takes content off this machine. It is on the allowlist for one concrete,
  // narrow reason: the daemon cannot publish an Artifact and the interactive session
  // must not see the spoochie, so the aside publishes the transcript.
  //
  // Without this, that narrow reason was a wide door: `Artifact` with any `file_path`
  // publishes whatever the aside could read, and what it can read is the whole repo,
  // `.env` included. The watcher looks at the incoming message, but the watcher is a
  // model and the corpus scores 23 of 24. This is not a model.
  if (e.tool_name === "Artifact") {
    const mine = transcriptPath(envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE") ?? "");
    const path = e.tool_input?.file_path;
    if (!envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE")) return decision("deny", "spoochie: here Artifact only publishes a spoochie's transcript, and this Claude is not handling one");
    if (typeof path !== "string" || resolve(path) !== resolve(mine)) {
      return decision("deny", `spoochie: Artifact here only publishes this spoochie's transcript (${mine}). Publishing anything else takes something off this machine that nobody agreed to let out.`);
    }
    return decision("allow", "");
  }

  if (e.tool_name !== "Bash") return decision("allow", "");

  const cmd = e.tool_input?.command;
  if (typeof cmd !== "string") return decision("deny", "spoochie: a Bash call with no command");

  const v = judgeBash(cmd, cli, cwd);
  return v.ok
    ? decision("allow", "")
    : decision("deny", `spoochie: this Claude handles a tunnel and only reads. Blocked because ${v.reason}. If you need that, say so through the tunnel with \`spoochie say\` and let the person on the other side do it.`);
}
