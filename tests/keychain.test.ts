import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("masking asks the keychain instead of remembering a state", () => {
  // Without this the migration undid itself: `load` fills in the real secret and any
  // later `save` (there is one in almost every operation) wrote it in the clear again.
  // It is decided by asking: if the keychain has the key, the file gets the marker.
  const source = readFileSync(new URL("../src/config.ts", import.meta.url), "utf8");
  const f = source.slice(source.indexOf("export function mask"), source.indexOf("export function touchContact"));
  expect(f).toContain("L.read(L.ACCOUNTS.signing)");
  expect(f).toContain("L.read(L.ACCOUNTS.nostr)");
  // And `save` always goes through it, not only when someone remembers.
  expect(source).toContain("JSON.stringify(mask(c, onDisk), null, 2)");
});

test("if the keychain does not answer the marker stays, and nothing gets signed with it", () => {
  const source = readFileSync(new URL("../src/config.ts", import.meta.url), "utf8");
  const f = source.slice(source.indexOf("export function fillFromKeychain"), source.indexOf("export function toKeychain"));
  // The pattern is `const v = L.read(...); if (v)`: with no value nothing is touched, so
  // spoochie says "I have no key" instead of signing with the string "@keychain" and the
  // other side dropping the envelopes without knowing why.
  expect(f).toContain("if (v)");
  expect(f).not.toContain("?? L.MARKER");
});

test("the two secrets that get moved are the two there are", () => {
  const { ACCOUNTS } = require("../src/keychain.ts");
  expect(Object.keys(ACCOUNTS).sort()).toEqual(["nostr", "signing"]);
  const cfg = readFileSync(new URL("../src/config.ts", import.meta.url), "utf8");
  // The ed25519 private key and the Nostr secret. If a third secret shows up in the
  // config, this test does not know it: that is why they are named here.
  expect(cfg).toContain("keys?: { pub: string; priv: string }");
  expect(cfg).toContain("nostr?: { sk?: string");
});

test("the accounts 0.11 kept for the removed transport are deleted, and nothing else is", () => {
  const { RETIRED_ACCOUNTS, ACCOUNTS } = require("../src/keychain.ts");
  expect([...RETIRED_ACCOUNTS].sort()).toEqual(["token-de-bot", "webhook-slack"]);
  for (const a of Object.values(ACCOUNTS)) expect(RETIRED_ACCOUNTS).not.toContain(a);
});

test("a keychain that does not answer at save time does not put the key in the clear", () => {
  // Found in the review of 2026-12-01: mask() asked the keychain on every save, and a
  // failed read (keychain locked mid-session) wrote the secret into config.json.
  // A fake `security` and `secret-tool` first on PATH: the real keychain is never touched.
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync: read } = require("node:fs");
  const { join } = require("node:path");
  const { tmpdir } = require("node:os");
  const { spawnSync } = require("node:child_process");
  const bin = mkdtempSync(join(tmpdir(), "sp-kc-bin-"));
  for (const name of ["security", "secret-tool"]) {
    // Present, so the backend is "available", but every lookup fails, as when locked.
    writeFileSync(join(bin, name), "#!/bin/sh\ncase \"$1\" in -h) exit 0;; *) exit 44;; esac\n");
    chmodSync(join(bin, name), 0o755);
  }
  const home = mkdtempSync(join(tmpdir(), "sp-kc-home-"));
  const priv = "f6".repeat(32);
  writeFileSync(join(home, "config.json"), JSON.stringify({ guardian: true, transcript: false, keys: { pub: "p", priv: "@keychain" } }));
  const script = `
    const Cfg = await import(${JSON.stringify(new URL("../src/config.ts", import.meta.url).pathname)});
    const c = Cfg.load();
    c.keys = { pub: "p", priv: ${JSON.stringify(priv)} };
    c.human = "Ana";
    Cfg.save(c);`;
  const env: Record<string, string> = { ...process.env as Record<string, string>, SPOOCHIE_HOME: home, PATH: `${bin}:/bin` };
  delete env.SPOOCHIE_KEYCHAIN_OFF;
  const r = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8" });
  expect(r.status).toBe(0);
  const disk = JSON.parse(read(join(home, "config.json"), "utf8"));
  expect(disk.human).toBe("Ana");
  expect(disk.keys.priv).toBe("@keychain");
  expect(JSON.stringify(disk)).not.toContain(priv);
});
