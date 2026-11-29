import { expect, test } from "bun:test";
import { audit, noSlack, eraseSetting } from "../src/doctor.ts";
import type * as Cfg from "../src/config.ts";

const line = (out: ReturnType<typeof audit>, what: string) => out.find(x => x.what === what);
const base: Cfg.Config = { guardian: true, transcript: false };

test("a clean config only says that closed spoochies keep no text", () => {
  // No spoochies of its own: on Linux CI another test file's closed spoochie with text sat in
  // the shared SPOOCHIE_HOME and this check read it (run of 2026-11-29 on PR #30).
  const out = audit(base, Date.now(), []);
  expect(line(out, "closed spoochies")?.ok).toBe(true);
  expect(line(out, "unredeemed invites")).toBeUndefined();
  expect(line(out, "contacts without a pinned key")).toBeUndefined();
  expect(line(out, "bot token at rest")).toBeUndefined();
});

test("each unredeemed invite is a nonce that still lets a key in", () => {
  const out = audit({ ...base, invites: { k1: { name: "Sam", at: Date.now() }, k2: { id: "U0X", at: Date.now() } } });
  const l = line(out, "unredeemed invites");
  expect(l?.ok).toBe("warn");
  expect(l?.detail).toContain("2 live");
  expect(l?.detail).toContain("Sam");
});

test("a contact with no pinned key is reported: their first signature is the one that gets pinned", () => {
  const out = audit({ ...base, contacts: { sam: { id: "U0S", name: "Sam" }, ana: { id: "U0A", name: "Ana", pk: "PK" } } });
  const l = line(out, "contacts without a pinned key");
  expect(l?.detail).toContain("Sam");
  expect(l?.detail).not.toContain("Ana");
});

test("the bot token at rest is named for what it is: the real edge", () => {
  const out = audit({ ...base, slack: { userId: "U0", botToken: "xoxb-x", pollMs: 20_000 } });
  const l = line(out, "bot token at rest");
  expect(l?.ok).toBe("warn");
  expect(l?.detail).toContain("Rotate it when someone leaves");
});

import { lastStart } from "../src/doctor.ts";

test("the hook's last start is read from disk, including when it failed", () => {
  expect(lastStart(null)).toBeNull();
  expect(lastStart("   ")).toBeNull();
  const ok = lastStart("2026-09-10T12:00:00Z\tok\tsession registered with spoochie 0.9.9");
  expect(ok?.ok).toBe(true);
  expect(ok?.detail).toContain("0.9.9");
  // A failure is not a warning: with no binary not a single spoochie arrives, and the
  // session where the error was printed may have closed days ago.
  // "failed" is the status word hooks/session-start.sh writes.
  const bad = lastStart("2026-09-10T12:00:00Z\tfailed\tthe binary does not match the SHA256SUMS");
  expect(bad?.ok).toBe(false);
  expect(bad?.detail).toContain("SHA256SUMS");
  expect(bad?.detail).toContain("2026-09-10T12:00:00Z");
  // A hook from 0.10 or earlier wrote "fallo" (in arranque.txt): it still reads as a failure.
  expect(lastStart("2026-09-10T12:00:00Z\tfallo\tthe binary does not match the SHA256SUMS")?.ok).toBe(false);
});

test("doctor says which of the three secrets are still in the clear in the file", () => {
  const inClear = audit({ ...base, keys: { pub: "P", priv: "SECRETA" }, nostr: { sk: "aaa", pk: "bbb" }, slack: { userId: "U0", botToken: "xoxb-x", pollMs: 20_000 } });
  const l = line(inClear, "secrets in config.json");
  expect(l?.detail).toContain("signing key");
  expect(l?.detail).toContain("Nostr key");
  expect(l?.detail).toContain("bot token");
  expect(l?.detail).toContain("spoochie keychain on");
  // The ones already in the keychain are not counted.
  const inKeychain = audit({ ...base, keys: { pub: "P", priv: "@keychain" }, nostr: { sk: "@keychain", pk: "bbb" } });
  expect(line(inKeychain, "secrets in config.json")).toBeUndefined();
  // "@llavero" is the marker 0.10 wrote: still a secret in the keychain, not one in the clear.
  const inKeychain10 = audit({ ...base, keys: { pub: "P", priv: "@llavero" }, nostr: { sk: "@llavero", pk: "bbb" } });
  expect(line(inKeychain10, "secrets in config.json")).toBeUndefined();
});

test("if all your contacts have a Nostr key, doctor says you no longer need the token", () => {
  const all = audit({ ...base,
    contacts: { sam: { id: "U_S", name: "Sam", npub: "a".repeat(64) }, ana: { id: "U_A", name: "Ana", npub: "b".repeat(64) } },
    slack: { userId: "U0", botToken: "xoxb-x", pollMs: 20_000 } });
  const l = line(all, "you no longer need the bot token");
  expect(l?.detail).toContain("2 contact(s)");
  expect(l?.detail).toContain("spoochie slack off");
  // With a single one lacking a key, no: that one would still need Slack.
  const mixed = audit({ ...base,
    contacts: { sam: { id: "U_S", name: "Sam", npub: "a".repeat(64) }, ana: { id: "U_A", name: "Ana" } },
    slack: { userId: "U0", botToken: "xoxb-x", pollMs: 20_000 } });
  expect(line(mixed, "you no longer need the bot token")).toBeUndefined();
});

test("without Slack doctor says spoochie works over Nostr, not that it is stuck on this machine", () => {
  const l = noSlack();
  expect(l.ok).toBe(true);
  expect(l.detail).toContain("Nostr");
  expect(l.detail).not.toContain("only works on this machine");
});

test("the delete on close line names Slack only when there is a Slack", () => {
  expect(eraseSetting(base).detail).toBe("on: closing deletes it on this machine");
  expect(eraseSetting({ ...base, eraseOnClose: false }).detail).toBe("off: conversations stay on disk");
  expect(eraseSetting({ ...base, slack: { botToken: "x" } } as Cfg.Config).detail).toContain("Slack");
});
