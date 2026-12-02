/**
 * An organization's policy: one JSON file an administrator puts on every machine (by
 * MDM, Ansible, an install script), outside any person's home. What it sets wins over
 * the person's own config.json, so a team can run its own relays and keep the topic
 * watcher on without asking each person to type a command.
 *
 *   macOS   /Library/Application Support/spoochie/policy.json
 *   Linux   /etc/spoochie/policy.json
 *   any     SPOOCHIE_POLICY=<path> points somewhere else (tests, a trial), but only on a
 *           machine with no system file: a person's shell must not swap their
 *           organization's policy for one of their own.
 *
 *   { "relays": ["wss://relay.example.org"], "guardian": true, "aside": true, "transcript": false,
 *     "guardianCommand": ["/usr/local/bin/codex", "exec", "-"] }
 *
 * Every key is optional. A key the file leaves out keeps the person's choice.
 * The person's own values stay in their config.json untouched, so removing the
 * policy brings them back. docs/CONFIGURATION.md lists every key.
 */
import { existsSync, readFileSync, statSync } from "node:fs";

export type Policy = {
  /** The relays everyone reads and publishes on, and the ones assumed for a contact whose relays are unknown. */
  relays?: string[];
  /** The topic watcher (guardian.ts). */
  guardian?: boolean;
  /** The read-only Claude that answers on a clean copy of the repo (aside.ts). */
  aside?: boolean;
  /** Publishing a conversation's transcript as an Artifact. */
  transcript?: boolean;
  /** The watcher's program, for a fleet without Claude Code: argv, prompt on stdin. */
  guardianCommand?: string[];
};

export type PolicyState =
  | { state: "none"; path: string }
  | { state: "ok"; path: string; policy: Policy }
  | { state: "invalid"; path: string; why: string };

/** Relays must be wss. ws:// is allowed only to this machine, for a relay under test. */
const RELAY = /^(wss:\/\/[^\s/]+(\/\S*)?|ws:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?)$/;
const MAX_RELAYS = 8;

/**
 * Whether a relay URL from anywhere (a contact, an invite, a roster, an envelope) is one
 * spoochie may use: the same shape the policy demands, and one the URL parser takes.
 * `wss://[` passed the old roster check and made nostr-tools throw inside deliver(),
 * which aborted every later group's roster send on each check.
 */
export function validRelay(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 200 || !RELAY.test(u)) return false;
  try { new URL(u); return true; } catch { return false; }
}

/** A relay list from outside, cleaned: only valid URLs, at most eight, no repeats. */
export const cleanRelays = (v: unknown): string[] => Array.isArray(v) ? [...new Set(v.filter(validRelay))].slice(0, MAX_RELAYS) : [];

export const SYSTEM_POLICY = process.platform === "darwin" ? "/Library/Application Support/spoochie/policy.json" : "/etc/spoochie/policy.json";

export function policyPath(system = SYSTEM_POLICY): string {
  const custom = process.env.SPOOCHIE_POLICY;
  if (custom && !existsSync(system)) return custom;
  return system;
}

/** Why a watcher command is not usable, or null. An argv list, never a shell line: the
 *  daemon runs it with execFile, so there is no quoting to get wrong. */
export function commandProblem(v: unknown): string | null {
  if (!Array.isArray(v) || !v.length || v.length > 16) return "must be a list of 1 to 16 strings, the program first";
  if (v.some(x => typeof x !== "string" || x.length > 500)) return "must hold only strings";
  // An empty argument is legitimate (`--setting-sources ""`); an empty program is not.
  if (!v[0]) return "must start with the program";
  return null;
}

/** Checks a parsed policy. Unknown keys are an error: a typo such as "gaurdian" must not
 *  silently leave the watcher off on a whole fleet. */
export function parsePolicy(j: unknown): { policy: Policy } | { why: string } {
  if (!j || typeof j !== "object" || Array.isArray(j)) return { why: "it is not a JSON object" };
  const p: Policy = {};
  for (const [k, v] of Object.entries(j)) {
    if (k === "relays") {
      if (!Array.isArray(v) || !v.length || v.length > MAX_RELAYS) return { why: `relays must be a list of 1 to ${MAX_RELAYS} URLs` };
      const bad = v.find(u => typeof u !== "string" || !RELAY.test(u));
      if (bad !== undefined) return { why: `relay ${JSON.stringify(bad)} is not a wss:// URL` };
      p.relays = v as string[];
    } else if (k === "guardianCommand") {
      const why = commandProblem(v);
      if (why) return { why: `guardianCommand ${why}` };
      p.guardianCommand = v as string[];
    } else if (k === "guardian" || k === "aside" || k === "transcript") {
      if (typeof v !== "boolean") return { why: `${k} must be true or false` };
      p[k] = v;
    } else if (k !== "$comment") {
      return { why: `unknown key ${JSON.stringify(k)}` };
    }
  }
  return { policy: p };
}

let cache: { path: string; mtimeMs: number; size: number; state: PolicyState } | null = null;

/** The policy as it is on disk now. Re-read only when the file changes, so a daemon picks
 *  up a new policy without a restart and a hot path pays for one stat. */
export function readPolicy(): PolicyState {
  const path = policyPath();
  let st: { mtimeMs: number; size: number };
  try { st = statSync(path); } catch { cache = null; return { state: "none", path }; }
  if (cache && cache.path === path && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.state;
  let state: PolicyState;
  try {
    const r = parsePolicy(JSON.parse(readFileSync(path, "utf8")));
    state = "why" in r ? { state: "invalid", path, why: r.why } : { state: "ok", path, policy: r.policy };
  } catch (e) {
    state = { state: "invalid", path, why: e instanceof SyntaxError ? "it does not parse as JSON" : String((e as Error).message ?? e) };
  }
  cache = { path, mtimeMs: st.mtimeMs, size: st.size, state };
  return state;
}

/** The last policy this process read whole, by path. */
const lastGood = new Map<string, Policy>();

/**
 * Just the rules. A file that does not parse (an MDM push cut halfway, a typo) does not
 * lift them: the last good version this process read stays, with the watcher forced on,
 * and `doctor` reports a FAIL. Up to 0.12.1 an invalid file set nothing at all, so a
 * broken push turned off every rule on the fleet.
 */
export function policy(): Policy {
  const s = readPolicy();
  if (s.state === "ok") { lastGood.set(s.path, s.policy); return s.policy; }
  if (s.state === "invalid") return { ...(lastGood.get(s.path) ?? {}), guardian: true };
  return {};
}

/** What to tell a person who just changed a setting the policy decides. Their value is
 *  saved, so it applies again if the policy goes away, but it does nothing meanwhile. */
export function overriddenNotice(keys: (keyof Policy)[]): string | null {
  const s = readPolicy();
  if (s.state !== "ok") return null;
  const set = keys.filter(k => s.policy[k] !== undefined);
  if (!set.length) return null;
  const shown = set.map(k => `${k} = ${JSON.stringify(s.policy[k])}`).join(", ");
  return `spoochie: your organization's policy (${s.path}) sets ${shown}. Your choice is saved, but the policy wins while that file is there.`;
}
