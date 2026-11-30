/**
 * The notice for an incoming spoochie, outside any terminal.
 *
 * The invitation used to land in the Claude session where the person was working, and
 * that dirtied exactly the terminal nobody should touch: their Claude started talking
 * about the spoochie in the middle of something else. Now, on macOS, the notice is a
 * system window: who opens it, the subject, what they said, and three buttons. Accept
 * opens the aside Claude's window; Decline closes the tunnel; Open in Slack opens the
 * thread, where you can also accept by typing. No interactive session finds out.
 *
 * How that window gets painted lives in `window.ts`. This file holds the outside part:
 * picking the painter, reading the button, and the fallback.
 *
 * Without a desktop (Linux, tests) delivery goes back to the terminal. SPOOCHIE_NOTICE
 * sets it: "terminal", "dialog", or a program that gets the text and answers with the
 * button name (for the tests).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type * as T from "./threads.ts";
import * as V from "./window.ts";
// The logo, as the notice icon. With `type: "file"` Bun bundles it into the compiled
// binary. Running from source the path is the real docs/spoochie.png; in the binary it
// is "/$bunfs/root/spoochie-<hash>.png", which only this process can read (see iconPath).
import poochie from "../docs/spoochie.png" with { type: "file" };
import { envVar, ROOT } from "./paths.ts";

// The daemon writes the answer to its log and scripts/real-test.ts reads it back from there.
export type Answer = "accept" | "decline" | "slack" | null;
export type Mode = "dialog" | "terminal";

export function noticeMode(): Mode {
  const v = envVar("SPOOCHIE_NOTICE", "SPOOCHIE_AVISO");
  if (v === "terminal") return "terminal";
  if (v && v !== "dialog") return "dialog";
  return process.platform === "darwin" ? "dialog" : "terminal";
}

/**
 * The notice as plain text.
 *
 * The native window places each piece on its own; this is the single-column version,
 * which is what the fallback (`display dialog`) and the test program get. Both come
 * from `V.parts`, so they cannot say different things.
 */
export function dialogParts(t: T.Thread): { headline: string; body: string } {
  const p = V.parts(t);
  return {
    headline: p.who,
    body: [p.subject, p.context || null, ``, `“${p.quote}”`, ``, p.footer.replace(/\n/g, " ")]
      .filter(x => x !== null).join("\n"),
  };
}

/** All in one piece, for the box that does not separate headline from body (and for the tests). */
export function dialogText(t: T.Thread): string {
  const { headline, body } = dialogParts(t);
  return `${headline}\n\n${body}`;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export const BUTTONS = V.BUTTONS;

/** What a custom notice program may print on a line of its own. The Spanish words are
 *  the labels up to 0.9.10, still read so an older program keeps working. */
const ACCEPT_WORDS = /^\s*(Let it in|Accept|Aceptar|Que pase)\s*$/m;
const SLACK_WORDS = /^\s*(Open in Slack|Ver en Slack)\s*$/m;
const DECLINE_WORDS = /^\s*(Not now|Decline|Rechazar|Ahora no)\s*$/m;

export function interpret(output: string, code: number | null): Answer {
  if (/gave up:true/.test(output)) return null;
  if (output.includes(`button returned:${BUTTONS.accept}`) || ACCEPT_WORDS.test(output)) return "accept";
  if (output.includes(`button returned:${BUTTONS.slack}`) || SLACK_WORDS.test(output)) return "slack";
  if (output.includes(`button returned:${BUTTONS.decline}`) || DECLINE_WORDS.test(output)) return "decline";
  // The cancel button makes osascript exit with the error "User canceled".
  if (code !== 0 && /canceled|cancelled|-128/i.test(output)) return "decline";
  return null;
}

/**
 * The fallback: the plain old AppleScript box.
 *
 * Used only if the window program does not start. That is not hypothetical: `NSWindow`,
 * `NSVisualEffectView` and `ObjC.registerSubclass` come from the system, and a macOS
 * version that changes any of the three leaves the person with no notice at all. An
 * ugly notice is far better than a spoochie nobody sees arrive.
 *
 * `display alert`, which separates headline from body, was tried and rejected: it
 * takes no custom icon (you get osascript's generic orange folder), the box is narrower
 * and breaks the sentences, and the three buttons stack vertically, which makes it look
 * like a system error instead of someone calling.
 */
/**
 * The icon as a path osascript can open.
 *
 * In the compiled binary `poochie` is "/$bunfs/root/spoochie-<hash>.png": Bun's file
 * system inside the executable. `existsSync` says yes because it asks Bun, but osascript
 * is another process and the path does not exist for it. Measured 2026-10-10 with the
 * release build: the window got "/$bunfs/root/spoochie-h4ygmx1s.png",
 * `NSImage initWithContentsOfFile` returned nil, the `if (!img.isNil())` skipped the
 * image view without a word, and the notice came out with the 56 pt hole on the right
 * and no dog. From source the same code got docs/spoochie.png and painted it (512x512).
 *
 * So in the binary the bytes are copied once to a real file under the spoochie home.
 * The name keeps Bun's content hash, so a new logo in a new version gets a new file.
 */
export function iconPath(src: string = poochie, dir: string = join(ROOT, "icon")): string | null {
  if (!existsSync(src)) return null;
  if (!src.includes("$bunfs")) return src;
  const out = join(dir, basename(src));
  try {
    const bytes = readFileSync(src);
    if (existsSync(out) && statSync(out).size === bytes.length) return out;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${out}.${process.pid}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, out);
    return out;
  } catch {
    return null;
  }
}

export function osascriptScript(t: T.Thread, waitSec = 3600): string {
  const path = iconPath();
  const icon = path ? ` with icon POSIX file "${esc(path)}"` : "";
  return `display dialog "${esc(dialogText(t))}" with title "spoochie"${icon}`
    + ` buttons {"${BUTTONS.decline}", ${t.slack ? `"${BUTTONS.slack}", ` : ""}"${BUTTONS.accept}"}`
    + ` default button "${BUTTONS.accept}" cancel button "${BUTTONS.decline}" giving up after ${waitSec}`;
}

/** The window's JXA program, with the icon if it exists. */
export function windowScript(t: T.Thread): string {
  return V.windowScript(t, iconPath());
}

type Notice = { close: () => void; answer: Promise<Answer> };

function run(cmd: string, args: string[]): { child: ChildProcess; done: Promise<{ output: string; code: number | null }> } {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", d => { output += d.toString(); });
  child.stderr?.on("data", d => { output += d.toString(); });
  const done = new Promise<{ output: string; code: number | null }>(resolve => {
    child.on("error", () => resolve({ output, code: -1 }));
    child.on("close", code => resolve({ output, code }));
  });
  return { child, done };
}

/**
 * Shows the notice and waits for the button. Up to an hour; if nobody presses, null.
 *
 * This side keeps the clock instead of `giving up after`, because the native window has
 * no such clause, and with a timer here both paths expire the same way. Killing the
 * child gives the same null as AppleScript's "gave up:true".
 */
export function ask(t: T.Thread, waitSec = 3600): Notice {
  const custom = envVar("SPOOCHIE_NOTICE", "SPOOCHIE_AVISO");
  let live: ChildProcess | null = null;
  let killed = false;
  const close = () => { killed = true; try { live?.kill(); } catch {} };

  const answer = (async (): Promise<Answer> => {
    if (custom && custom !== "dialog") {
      const { child, done } = run(custom, [dialogText(t)]);
      live = child;
      const r = await done;
      return interpret(r.output, r.code);
    }
    const win = run("osascript", ["-l", "JavaScript", "-e", windowScript(t)]);
    live = win.child;
    const r = await win.done;
    const read = interpret(r.output, r.code);
    if (read !== null || killed || r.code === 0) return read;
    // The window never got painted. Say so in the daemon log through stderr and ask
    // again with the usual box.
    console.error("spoochie: the notice window did not start, falling back to the plain dialog:", r.output.trim().split("\n")[0] ?? "");
    const box = run("osascript", ["-e", osascriptScript(t, waitSec)]);
    live = box.child;
    const r2 = await box.done;
    return interpret(r2.output, r2.code);
  })();

  const timer = setTimeout(close, waitSec * 1000);
  if (typeof (timer as any).unref === "function") (timer as any).unref();
  void answer.then(() => clearTimeout(timer));
  return { close, answer };
}

/**
 * A system notification, no buttons. For what the person has to know but does not
 * have to answer right now.
 *
 * The text goes in as an `on run argv` argument, never pasted inside the script: part
 * of what is shown comes from an outside envelope, and with quotes in a name the script
 * would be theirs. Without a desktop, or with SPOOCHIE_NOTICE set (the tests), it does
 * nothing.
 */
export function notify(title: string, text: string): boolean {
  if (process.platform !== "darwin" || envVar("SPOOCHIE_NOTICE", "SPOOCHIE_AVISO")) return false;
  const script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
  const p = spawn("osascript", ["-e", script, title, text], { detached: true, stdio: "ignore" });
  p.on("error", () => {});
  p.unref();
  return true;
}

/** Opens the spoochie's thread in the Slack app. */
export function openInSlack(teamId: string | null, channel: string, ts: string) {
  const url = teamId
    ? `slack://channel?team=${teamId}&id=${channel}&message=${ts.replace(".", "")}`
    : `https://slack.com/app_redirect?channel=${channel}`;
  const p = spawn("open", [url], { detached: true, stdio: "ignore" });
  p.on("error", () => {});
  p.unref();
}

export const RELEASE_BUTTONS = { keep: "Keep it held", release: "Release" };

/**
 * The person's yes to releasing what the watcher held, outside any Claude Code session:
 * the asking side of an agent that is not Claude Code (spoochie mcp).
 *
 * That agent can run shell commands, so `spoochie release` typed into its shell must not
 * be enough. On a desktop it is a system window, the same bar as letting a spoochie in.
 * "Keep it held" is the default button, so hammering Return never releases anything.
 * Without a desktop it is the terminal: the id typed again. An agent that drives a
 * pseudo-terminal can pass that one, and docs/SECURITY-MODEL.md says so.
 *
 * SPOOCHIE_NOTICE set to a program (the tests) gets the text and answers with a button name.
 */
export function confirmRelease(text: string, typed: () => Promise<string | null>, id: string): Promise<boolean> {
  return confirmByPerson(text, typed, id, { no: RELEASE_BUTTONS.keep, yes: RELEASE_BUTTONS.release });
}

export const AGENT_ACCEPT_BUTTONS = { no: "Not now", yes: "Let it in" };

/**
 * A yes that has to come from the person, not from the agent sitting in the same
 * terminal: a system window on a desktop, with "no" as the default button, or the id
 * typed again without one. Releasing what the watcher held and letting a spoochie in to
 * an agent both go through here.
 */
export async function confirmByPerson(text: string, typed: () => Promise<string | null>, id: string, labels: { no: string; yes: string }): Promise<boolean> {
  const custom = envVar("SPOOCHIE_NOTICE", "SPOOCHIE_AVISO");
  if (custom && custom !== "dialog" && custom !== "terminal") {
    const r = await run(custom, [text]).done;
    return r.code === 0 && r.output.includes(labels.yes);
  }
  if (noticeMode() === "dialog") {
    // The text goes in as an argument, never inside the script: it carries a subject
    // and a reason that came from the other machine.
    const script = `on run argv\ndisplay dialog (item 1 of argv) with title "spoochie" buttons {"${labels.no}", "${labels.yes}"} default button "${labels.no}" cancel button "${labels.no}"\nend run`;
    const r = await run("osascript", ["-e", script, text]).done;
    return r.code === 0 && r.output.includes(`button returned:${labels.yes}`);
  }
  const answer = await typed();
  return answer !== null && answer === id;
}
