import { afterEach, expect, test } from "bun:test";
import { deadline } from "./wait.ts";
import { writeFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { parsePolicy, readPolicy, policy, overriddenNotice, policyPath } from "../src/policy.ts";
import * as Cfg from "../src/config.ts";
import { myRelays, fallbackRelays, DEFAULT_RELAYS } from "../src/nostr.ts";
import { policyLine } from "../src/doctor.ts";

const FILE = join(process.env.SPOOCHIE_HOME!, "policy-under-test.json");
const NONE = process.env.SPOOCHIE_POLICY!;
let bump = 0;

/** Writes the policy and moves its mtime, so the cache sees a change even within one millisecond. */
function install(text: string) {
  writeFileSync(FILE, text);
  const t = new Date(Date.now() + ++bump * 1000);
  utimesSync(FILE, t, t);
  process.env.SPOOCHIE_POLICY = FILE;
}

afterEach(() => { process.env.SPOOCHIE_POLICY = NONE; rmSync(FILE, { force: true }); });

test("with no policy file nothing changes: public relays and the person's own settings", () => {
  expect(readPolicy().state).toBe("none");
  expect(policy()).toEqual({});
  expect(fallbackRelays()).toEqual(DEFAULT_RELAYS);
  expect(policyLine(readPolicy()).ok).toBe(true);
});

test("an organization's relays replace the public ones, for me and for contacts whose relays are unknown", () => {
  install(JSON.stringify({ relays: ["wss://relay.example.org"] }));
  expect(myRelays({ guardian: true, transcript: false })).toEqual(["wss://relay.example.org"]);
  // Even when the person chose their own: the organization decides where its traffic goes.
  expect(myRelays({ guardian: true, transcript: false, nostr: { relays: ["wss://elsewhere.example.com"] } })).toEqual(["wss://relay.example.org"]);
  expect(fallbackRelays()).toEqual(["wss://relay.example.org"]);
});

test("the policy wins in settings() but never reaches the person's config.json", () => {
  const c = Cfg.load();
  c.guardian = false; c.aside = true;
  Cfg.save(c);
  install(JSON.stringify({ guardian: true, aside: false }));
  expect(Cfg.settings().guardian).toBe(true);
  expect(Cfg.settings().aside).toBe(false);
  // The file still has the person's choice, so removing the policy brings it back.
  expect(Cfg.load().guardian).toBe(false);
  expect(Cfg.load().aside).toBe(true);
  process.env.SPOOCHIE_POLICY = NONE;
  expect(Cfg.settings().guardian).toBe(false);
});

test("a changed policy file is read again without a restart", () => {
  install(JSON.stringify({ guardian: true }));
  expect(policy().guardian).toBe(true);
  install(JSON.stringify({ guardian: false }));
  expect(policy().guardian).toBe(false);
});

test("a typo or a wrong type makes the whole file invalid, and doctor reports it as a FAIL", () => {
  for (const [text, why] of [
    [`{"gaurdian": true}`, "unknown key"],
    [`{"guardian": "yes"}`, "true or false"],
    [`{"relays": ["https://relay.example.org"]}`, "not a wss:// URL"],
    [`{"relays": []}`, "1 to 8"],
    [`{"relays": ["ws://relay.example.org"]}`, "not a wss:// URL"],
    [`[1]`, "not a JSON object"],
    [`{ guardian: true }`, "does not parse"],
  ] as const) {
    install(text);
    const s = readPolicy();
    expect(s.state).toBe("invalid");
    if (s.state === "invalid") expect(s.why).toContain(why);
    // It lifts nothing: the watcher is forced on (no good version was read before).
    expect(policy().guardian).toBe(true);
    expect(policyLine(s).ok).toBe(false);
  }
});

test("ws:// is accepted only to this machine, for a relay under test", () => {
  expect(parsePolicy({ relays: ["ws://localhost:7777"] })).toEqual({ policy: { relays: ["ws://localhost:7777"] } });
  expect(parsePolicy({ relays: ["ws://127.0.0.1:7777/x"] })).toHaveProperty("policy");
  expect(parsePolicy({ $comment: "set by IT", aside: false })).toEqual({ policy: { aside: false } });
});

test("changing a setting the policy decides says so, and one it leaves alone says nothing", () => {
  install(JSON.stringify({ guardian: true }));
  expect(overriddenNotice(["guardian"])).toContain("guardian = true");
  expect(overriddenNotice(["transcript"])).toBeNull();
  expect(policyLine(readPolicy()).detail).toContain("guardian true");
});

test("the daemon's Nostr bridge listens on the organization's relays, not on the person's", async () => {
  const N = await import("../src/nostr.ts");
  const c = Cfg.load();
  N.myKeys(c);
  c.nostr = { ...c.nostr, relays: ["wss://elsewhere.example.com"] };
  Cfg.save(c);
  install(JSON.stringify({ relays: ["wss://relay.example.org", "wss://backup.example.org"] }));
  const bridge = N.NostrBridge.fromConfig({} as any, N.filePool(join(process.env.SPOOCHIE_HOME!, "pool-policy")));
  expect(bridge?.relays).toEqual(["wss://relay.example.org", "wss://backup.example.org"]);
});

test("a broken policy file keeps the last good one, watcher on, instead of lifting every rule", () => {
  // Found in the review of 2026-12-01: an invalid file set nothing, so a push cut halfway
  // turned the organization's relays and watcher off on every machine.
  install(JSON.stringify({ relays: ["wss://relay.example.org"], guardian: false, aside: false }));
  expect(policy().relays).toEqual(["wss://relay.example.org"]);
  install(`{ "relays": ["wss://relay.example.org"`);
  expect(readPolicy().state).toBe("invalid");
  expect(policy()).toEqual({ relays: ["wss://relay.example.org"], guardian: true, aside: false });
  expect(fallbackRelays()).toEqual(["wss://relay.example.org"]);
});

test("SPOOCHIE_POLICY does not replace a system policy that exists", () => {
  install(JSON.stringify({ guardian: true }));
  expect(policyPath(join(process.env.SPOOCHIE_HOME!, "no-system-file.json"))).toBe(FILE);
  // With an organization's file in place, a person's shell cannot point elsewhere.
  const system = join(process.env.SPOOCHIE_HOME!, "system-policy.json");
  writeFileSync(system, "{}");
  expect(policyPath(system)).toBe(system);
  rmSync(system);
});

test("relay URLs from outside are checked the way the policy checks its own", async () => {
  const { validRelay, cleanRelays } = await import("../src/policy.ts");
  expect(validRelay("wss://relay.example.org")).toBe(true);
  expect(validRelay("ws://localhost:7777")).toBe(true);
  for (const bad of ["wss://[", "ws://relay.example.org", "https://relay.example.org", "wss://a b", 42, null]) expect(validRelay(bad)).toBe(false);
  expect(cleanRelays(["wss://a.example", "wss://a.example", "wss://[", 3])).toEqual(["wss://a.example"]);
  expect(cleanRelays("wss://a.example")).toEqual([]);
});

test("doctor shows the aside and the transcript the policy decides, not the person's own choice", async () => {
  // Found in the review of 2026-12-01: with aside true in the policy and false in
  // config.json, doctor said "off" while the daemon ran the aside.
  const { check } = await import("../src/doctor.ts");
  const c = Cfg.load();
  c.aside = false; c.transcript = false;
  Cfg.save(c);
  install(JSON.stringify({ aside: true, transcript: true }));
  const lines = await check();
  expect(lines.find(l => l.what === "aside Claude")?.detail).toStartWith("on");
  expect(lines.find(l => l.what === "transcript")?.detail).toStartWith("on");
}, deadline(30_000));
