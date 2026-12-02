import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Cfg from "../src/config.ts";
import * as R from "../src/rotate.ts";
import { applyInvite, createInvite, readInvite } from "../src/join.ts";
import { helloByNostr, newInvite } from "../src/keys.ts";
import { myKeys as nostrKeys } from "../src/nostr.ts";
import { newKeys } from "../src/signing.ts";
import { deadline } from "./wait.ts";

/** Edu, who will rotate, and Ana, who knows him: high trust, one repo without a dialog. */
function pair() {
  const edu = { human: "Edu", guardian: false, transcript: false, keys: newKeys() } as Cfg.Config;
  const eduN = nostrKeys(edu);
  const ana = { human: "Ana", guardian: false, transcript: false, keys: newKeys() } as Cfg.Config;
  const anaN = nostrKeys(ana);
  Cfg.addContact(edu, { id: `nostr:${anaN.pk}`, name: "Ana", pk: ana.keys!.pub, npub: anaN.pk });
  Object.assign(Cfg.contactByNpub(edu, anaN.pk)!, { direct: true });
  Cfg.addContact(ana, { id: `nostr:${eduN.pk}`, name: "Edu", pk: edu.keys!.pub, npub: eduN.pk });
  Object.assign(Cfg.contactByNpub(ana, eduN.pk)!, { direct: true, level: "high", auto: ["shop"] });
  return { edu, ana, anaN, oldNp: eduN.pk };
}

/** What `spoochie rotate` leaves for Ana: the invite line, read back as her join reads it. */
function rotateFor(edu: Cfg.Config) {
  const r = R.rotate(edu, () => nostrKeys({} as Cfg.Config));
  const self = { id: `nostr:${edu.nostr!.pk}`, name: "Edu", pk: edu.keys!.pub, np: edu.nostr!.pk! };
  const { k, code } = newInvite(edu, { id: r.to[0].id, name: r.to[0].name });
  return { r, k, code, inv: readInvite(createInvite({ i: self, k, c: 1, x: r.replaces }))! };
}

test("a rotated key reaches a contact as the same entry, with its trust and repos, and only with the old key's signature", () => {
  const { edu, ana, anaN, oldNp } = pair();
  const oldPk = edu.keys!.pub;
  const { r, k, code, inv } = rotateFor(edu);
  expect(edu.nostr!.pk).not.toBe(oldNp);
  expect(edu.keys!.pub).not.toBe(oldPk);
  expect(r.to).toEqual([{ id: `nostr:${anaN.pk}`, name: "Ana" }]);
  expect(inv.x?.np).toBe(oldNp);
  // Ana's join.
  expect(R.replaceProblem(ana, inv)).toBeNull();
  expect(applyInvite(ana, inv, { username: "ana" })).toEqual({ replaced: "Edu" });
  expect(Object.keys(ana.contacts!)).toEqual(["edu"]);
  expect(ana.contacts!.edu).toMatchObject({ npub: edu.nostr!.pk, pk: edu.keys!.pub, level: "high", auto: ["shop"], direct: true });
  // Ana's hello reaches Edu's new key with the nonce and the code: she is the contact he had.
  const d = helloByNostr(edu, { from: anaN.pk, name: "Ana", k, code });
  expect(d).toMatchObject({ ok: true, binding: "same", id: `nostr:${anaN.pk}` });
});

test("an invite that claims to replace someone without their old key's signature is refused", () => {
  const { ana, oldNp } = pair();
  const mallory = { keys: newKeys() } as Cfg.Config;
  const mN = nostrKeys(mallory);
  // Mallory signs with her own key, claiming to be Edu's new one.
  const forged = readInvite(createInvite({
    i: { id: `nostr:${mN.pk}`, name: "Edu", pk: mallory.keys!.pub, np: mN.pk }, k: "a".repeat(22), c: 1,
    x: { np: oldNp, s: R.replaceSig(mallory.keys!.priv, mN.pk, mallory.keys!.pub) },
  }))!;
  expect(R.replaceProblem(ana, forged)).toContain("old key did not sign it");
  expect(Cfg.contactByNpub(ana, mN.pk)).toBeNull();
  // Someone who never had that key gets a plain new contact: nothing to take over.
  const stranger = { human: "Zoe" } as Cfg.Config;
  expect(R.replaceProblem(stranger, forged)).toBeNull();
});

test("rotate waits while a spoochie is open, a group is shared, a group list is pending, or the keychain is locked", () => {
  const { edu } = pair();
  expect(R.blockers(edu, [])).toEqual([]);
  expect(R.blockers(edu, [{ id: "a1b2", subject: "the bug" }])[0]).toContain("spoochie a1b2");
  const shared = { ...edu, groups: { g1: { id: "g1", name: "team", members: [{}, {}] } } } as unknown as Cfg.Config;
  expect(R.blockers(shared, [])[0]).toContain("group team");
  const alone = { ...edu, groups: { g1: { id: "g1", name: "solo", members: [{}] } } } as unknown as Cfg.Config;
  expect(R.blockers(alone, [])).toEqual([]);
  const waiting = { ...edu, pendingGroups: { g2: { name: "ops", admin: "x", at: 0 } } } as Cfg.Config;
  expect(R.blockers(waiting, [])[0]).toContain("group ops");
  const locked = { ...edu, nostr: { ...edu.nostr, sk: "@keychain" } } as Cfg.Config;
  expect(R.blockers(locked, []).join(" ")).toContain("keychain");
});

test("spoochie rotate asks for --yes, then prints one invite per contact with its code apart", async () => {
  const { edu, oldNp } = pair();
  const h = mkdtempSync(join(tmpdir(), "sp-rotate-"));
  mkdirSync(join(h, "sessions"), { recursive: true, mode: 0o700 });
  writeFileSync(join(h, "config.json"), JSON.stringify(edu), { mode: 0o600 });
  const run = async (args: string[]) => {
    const p = Bun.spawn(["bun", "run", new URL("../src/cli.ts", import.meta.url).pathname, ...args], {
      env: { ...process.env, SPOOCHIE_HOME: h, SPOOCHIE_OFFLINE: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  const ask = await run(["rotate"]);
  expect(ask.code).toBe(0);
  expect(ask.out).toContain("--yes");
  expect(JSON.parse(readFileSync(join(h, "config.json"), "utf8")).nostr.pk).toBe(oldNp);
  const go = await run(["rotate", "--yes"]);
  expect(go.code).toBe(0);
  const after = JSON.parse(readFileSync(join(h, "config.json"), "utf8"));
  expect(after.nostr.pk).not.toBe(oldNp);
  expect(go.out).toContain("----- for Ana -----");
  expect(go.err).toMatch(/\d{3} ?\d{3}/);
  expect(Object.keys(after.invites)).toHaveLength(1);
  // The line carries the replacement and not the code.
  const line = go.out.split(/\s+/).find(w => readInvite(w)?.x);
  expect(readInvite(line!)?.x?.np).toBe(oldNp);
  const code = Object.values(after.invites as Record<string, { code: string }>)[0].code;
  expect(go.out).not.toContain(code);
}, deadline(30_000));
