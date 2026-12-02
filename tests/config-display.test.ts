import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `spoochie config` runs inside Claude Code, so what it prints goes into the session's
 * transcript and to the model. Found in the review of 2026-12-01: it printed the whole
 * config, signing key and Nostr secret included.
 */
test("spoochie config prints no private key, no Nostr secret and no invite code", () => {
  const h = mkdtempSync(join(tmpdir(), "sp-cfgshow-"));
  mkdirSync(join(h, "sessions"), { recursive: true, mode: 0o700 });
  const priv = "a1".repeat(32), sk = "b2".repeat(32), code = "482913", nonce = "n" + "c3".repeat(10);
  writeFileSync(join(h, "config.json"), JSON.stringify({
    human: "Ana", guardian: true, transcript: false,
    keys: { pub: "d4".repeat(32), priv },
    nostr: { sk, pk: "e5".repeat(32), relays: ["wss://relay.example.com"] },
    invites: { [nonce]: { name: "Sam", at: Date.now(), code, tries: 0 } },
  }), { mode: 0o600 });
  const r = spawnSync("bun", ["run", join(import.meta.dir, "..", "src", "cli.ts"), "config", "--transcript", "off"], {
    env: { ...process.env, SPOOCHIE_HOME: h, SPOOCHIE_OFFLINE: "1", SPOOCHIE_POLICY: join(h, "no-policy.json") }, encoding: "utf8",
  });
  expect(r.status).toBe(0);
  for (const secret of [priv, sk, code, nonce]) expect(r.stdout).not.toContain(secret);
  // What a person checks is still there.
  expect(r.stdout).toContain("d4".repeat(32));
  expect(r.stdout).toContain("e5".repeat(32));
  expect(r.stdout).toContain("Sam");
  expect(r.stdout).toContain("(hidden)");
  // And nothing was lost on disk.
  const disk = JSON.parse(readFileSync(join(h, "config.json"), "utf8"));
  expect(disk.keys.priv === priv || disk.keys.priv === "@keychain").toBe(true);
  expect(disk.invites[nonce].code).toBe(code);
});
