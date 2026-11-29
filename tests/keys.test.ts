import { expect, test } from "bun:test";
import * as Cfg from "../src/config.ts";
import { newInvite, newCode, redeemInvite, bindKey, helloByNostr, helloBySlack, INVITE_EXPIRES_MS, GROUP_INVITE_EXPIRES_MS } from "../src/keys.ts";

const cfg = (): Cfg.Config => ({ guardian: false, transcript: false } as any);
const K_SAM = "a".repeat(64), K_X = "f".repeat(64), K_BEA = "b".repeat(64);

test("an invite is redeemed only once and expires after 30 days", () => {
  const c = cfg();
  const { k } = newInvite(c, { id: "U_SAM", name: "Sam" }, 1000);
  expect(k).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  expect(redeemInvite(c, "does-not-exist", 2000)).toBeNull();
  expect(redeemInvite(c, k, 2000)).toEqual({ id: "U_SAM", name: "Sam" });
  expect(redeemInvite(c, k, 3000)).toBeNull();
  const { k: old } = newInvite(c, { name: "Sam" }, 1000);
  expect(redeemInvite(c, old, 1000 + INVITE_EXPIRES_MS + 1)).toBeNull();
});

test("a key already in the contacts is not replaced, and one key does not hang off two ids", () => {
  const c = cfg();
  expect(bindKey(c, { id: "U_SAM", name: "Sam", npub: K_SAM })).toBe("nueva");
  expect(bindKey(c, { id: "U_SAM", name: "Sam", npub: K_SAM, relays: ["wss://nuevo"] })).toBe("igual");
  expect((Cfg.contactById(c, "U_SAM") as any).relays).toEqual(["wss://nuevo"]);
  expect(bindKey(c, { id: "U_SAM", name: "Sam", npub: K_X })).toBe("conflicto");
  expect((Cfg.contactById(c, "U_SAM") as any).npub).toBe(K_SAM);
  expect(bindKey(c, { id: "U_OTRO", name: "Otro", npub: K_SAM })).toBe("conflicto");
  expect(Cfg.contactById(c, "U_OTRO")).toBeNull();
});

test("a hello over Nostr only gets in with my invite's nonce, and is bound to what I wrote down", () => {
  const c = cfg();
  Cfg.addContact(c, { id: "U_SAM", name: "Sam" });
  // The 07-09 attack: a stranger claims to be Sam's Slack. No nonce, out.
  expect(helloByNostr(c, { from: K_X, name: "Sam" })).toMatchObject({ ok: false });
  expect((Cfg.contactById(c, "U_SAM") as any).npub).toBeUndefined();
  // I invite Sam; their hello carries the nonce: it is bound to the id I wrote down, even if the hello says another name.
  const { k, code } = newInvite(c, { id: "U_SAM", name: "Sam" });
  const d = helloByNostr(c, { from: K_SAM, name: "Samuel", k, code, relays: ["wss://sam"] });
  expect(d).toMatchObject({ ok: true, id: "U_SAM", name: "Sam", vinculo: "nueva" });
  expect((Cfg.contactById(c, "U_SAM") as any).npub).toBe(K_SAM);
  // The same nonce does not count twice, not even for another key.
  expect(helloByNostr(c, { from: K_X, name: "Sam", k, code })).toMatchObject({ ok: false });
  // A known key can say hello again without a nonce (relay change), but cannot change id.
  expect(helloByNostr(c, { from: K_SAM, name: "Sam", relays: ["wss://otro"] })).toMatchObject({ ok: true, vinculo: "igual" });
  // Even with a valid nonce, nobody replaces Sam's key.
  const { k: k2, code: c2 } = newInvite(c, { id: "U_SAM", name: "Sam" });
  expect(helloByNostr(c, { from: K_X, name: "Sam", k: k2, code: c2 })).toMatchObject({ ok: false });
  expect((Cfg.contactById(c, "U_SAM") as any).npub).toBe(K_SAM);
  // A printed invite (no id) binds to the key, never to a Slack id the hello claims.
  const { k: k3, code: c3 } = newInvite(c, { name: "Sam" });
  expect(helloByNostr(c, { from: K_BEA, name: "Sam", k: k3, code: c3 })).toMatchObject({ ok: true, id: `nostr:${K_BEA}`, name: "Sam" });
});

test("a hello over Slack only gets in signed with the already pinned key, or from an id already in the contacts", () => {
  const c = cfg();
  Cfg.addContact(c, { id: "U_BEA", name: "Bea", pk: "PK_BEA" });
  Cfg.addContact(c, { id: "U_SAM", name: "Sam" });
  // Unsigned or with a forged signature: no, even if the id is known. That is how it was before 07-09.
  expect(helloBySlack(c, { from: "U_BEA", name: "Bea", np: K_X, verdict: "sin-firma" })).toMatchObject({ ok: false });
  expect(helloBySlack(c, { from: "U_BEA", name: "Bea", np: K_X, verdict: "mala" })).toMatchObject({ ok: false });
  expect((Cfg.contactById(c, "U_BEA") as any).npub).toBeUndefined();
  // An id not in the contacts does not get added just for signing correctly the first time.
  expect(helloBySlack(c, { from: "U_NADIE", name: "Nadie", np: K_X, verdict: "nueva" })).toMatchObject({ ok: false });
  expect(Cfg.contactById(c, "U_NADIE")).toBeNull();
  // Signed with Bea's pinned key: gets in.
  expect(helloBySlack(c, { from: "U_BEA", name: "Bea", np: K_BEA, verdict: "ok" })).toMatchObject({ ok: true, vinculo: "nueva" });
  // Sam is in the contacts with no pinned key: their first signature counts (as with their envelopes).
  expect(helloBySlack(c, { from: "U_SAM", name: "Sam", np: K_SAM, verdict: "nueva" })).toMatchObject({ ok: true });
  // And once there is a key, nobody changes it over Slack even with a good signature.
  expect(helloBySlack(c, { from: "U_BEA", name: "Bea", np: K_X, verdict: "ok" })).toMatchObject({ ok: false });
  expect((Cfg.contactById(c, "U_BEA") as any).npub).toBe(K_BEA);
});

test("an invite for a group hands the group to whoever redeems it, and marks the contact as met directly", () => {
  const c = cfg();
  const { k, code } = newInvite(c, { name: "Ana", grupo: "G1234567" });
  const d = helloByNostr(c, { from: K_BEA, name: "Ana", k, code });
  expect(d).toMatchObject({ ok: true, name: "Ana", grupo: "G1234567" });
  expect((Cfg.contactByNpub(c, K_BEA) as any).directo).toBe(true);
});

/**
 * The verification code (0.10). The line alone used to be a bearer credential for 30
 * days: whoever read it first (a forwarded mail, a chat) joined as the invited person,
 * and the real person's join then failed because the nonce was spent.
 */
test("the code is six digits from the CSPRNG, and every invite gets its own", () => {
  const c = cfg();
  const codes = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const { code } = newInvite(c, { name: `P${i}` });
    expect(code).toMatch(/^\d{6}$/);
    codes.add(code);
  }
  // 200 draws out of a million: a repeat or two is possible, a constant is not.
  expect(codes.size).toBeGreaterThan(190);
  expect(newCode()).toMatch(/^\d{6}$/);
});

test("a hello with the wrong code is refused, counted, and leaves the nonce for the real person", () => {
  const c = cfg();
  const { k, code } = newInvite(c, { name: "Ana" });
  const wrong = code === "000000" ? "000001" : "000000";
  const d = helloByNostr(c, { from: K_X, name: "Ana", k, code: wrong });
  expect(d).toMatchObject({ ok: false, changed: true });
  // The reason goes to the log and to desconocidos.json: never the code itself.
  expect(JSON.stringify(d)).not.toContain(code);
  expect(JSON.stringify(d)).not.toContain(wrong);
  expect(Cfg.contactByNpub(c, K_X)).toBeNull();
  expect((c.invitaciones as any)[k]).toMatchObject({ tries: 1 });
  // The real Ana, with the right code, typed with a space as it was printed: in.
  const ok = helloByNostr(c, { from: K_BEA, name: "Ana", k, code: `${code.slice(0, 3)} ${code.slice(3)}` });
  expect(ok).toMatchObject({ ok: true, id: `nostr:${K_BEA}`, name: "Ana" });
  expect(c.invitaciones?.[k]).toBeUndefined();
});

test("three wrong codes delete the invite, and then not even the right one gets in", () => {
  const c = cfg();
  const { k, code } = newInvite(c, { name: "Ana" });
  const wrong = (n: number) => String((Number(code) + n) % 1_000_000).padStart(6, "0");
  expect(helloByNostr(c, { from: K_X, name: "Ana", k, code: wrong(1) })).toMatchObject({ ok: false, changed: true });
  expect(helloByNostr(c, { from: K_X, name: "Ana", k, code: wrong(2) })).toMatchObject({ ok: false, changed: true });
  const third = helloByNostr(c, { from: K_X, name: "Ana", k, code: wrong(3) });
  expect(third).toMatchObject({ ok: false, changed: true });
  expect((third as { motivo: string }).motivo).toContain("the invite is deleted");
  expect(c.invitaciones?.[k]).toBeUndefined();
  expect(helloByNostr(c, { from: K_BEA, name: "Ana", k, code })).toMatchObject({ ok: false });
  expect(Cfg.contactByNpub(c, K_BEA)).toBeNull();
});

test("a hello with no code for a coded invite is refused without spending a try", () => {
  const c = cfg();
  const { k, code } = newInvite(c, { name: "Ana" });
  // What a joiner older than 0.10 sends: no `code` field at all.
  const d = helloByNostr(c, { from: K_BEA, name: "Ana", k });
  // noCode: the joiner's screen said it worked, so the daemon tells the inviter why it didn't.
  expect(d).toMatchObject({ ok: false, noCode: true });
  expect((d as { changed?: boolean }).changed).toBeUndefined();
  expect((c.invitaciones as any)[k].tries).toBe(0);
  // Garbage in the field is a wrong code, not a missing one.
  expect(helloByNostr(c, { from: K_X, name: "Ana", k, code: 123456 })).toMatchObject({ ok: false, changed: true });
  expect(helloByNostr(c, { from: K_BEA, name: "Ana", k, code })).toMatchObject({ ok: true });
});

test("an invite recorded before 0.10, with no code, still lets its hello in as before", () => {
  const c = cfg();
  c.invitaciones = { kkkkkkkkkkkkkkkkkkkkkk: { name: "Ana", at: Date.now() } };
  expect(helloByNostr(c, { from: K_BEA, name: "Ana", k: "kkkkkkkkkkkkkkkkkkkkkk" })).toMatchObject({ ok: true, name: "Ana" });
});

/** A group invite lets a key into every member's contacts, so it lives 72 hours, not 30 days. */
test("a group invite expires after 72 hours, a direct one after 30 days", () => {
  expect(GROUP_INVITE_EXPIRES_MS).toBe(72 * 3600 * 1000);
  const c = cfg();
  const t0 = 1_000_000;
  const g = newInvite(c, { name: "Ana", grupo: "G1234567" }, t0);
  const d = newInvite(c, { name: "Bea" }, t0);
  // Just inside 72 hours both are alive.
  const inside = t0 + GROUP_INVITE_EXPIRES_MS;
  expect(helloByNostr(c, { from: K_SAM, name: "Ana", k: g.k, code: g.code }, inside)).toMatchObject({ ok: true, grupo: "G1234567" });
  const g2 = newInvite(c, { name: "Ana2", grupo: "G1234567" }, t0);
  // One millisecond past 72 hours: the group one is gone, the direct one is not.
  const after = t0 + GROUP_INVITE_EXPIRES_MS + 1;
  expect(helloByNostr(c, { from: K_X, name: "Ana2", k: g2.k, code: g2.code }, after)).toMatchObject({ ok: false });
  expect(c.invitaciones?.[g2.k]).toBeUndefined();
  expect(c.invitaciones?.[d.k]).toBeDefined();
  expect(helloByNostr(c, { from: K_BEA, name: "Bea", k: d.k, code: d.code }, t0 + INVITE_EXPIRES_MS)).toMatchObject({ ok: true, name: "Bea" });
  const d2 = newInvite(c, { name: "Cris" }, t0);
  expect(redeemInvite(c, d2.k, t0 + INVITE_EXPIRES_MS + 1)).toBeNull();
});

test("a hello whose nonce is the name of an Object property gets nobody in", () => {
  // JSON.parse gives every map Object's prototype: invitaciones["constructor"] is a function,
  // which used to count as a valid invite with no code, so a stranger who knew the npub joined.
  const c = JSON.parse(JSON.stringify({ guardian: false, transcript: false, invitaciones: {} })) as Cfg.Config;
  for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    expect(redeemInvite(c, k)).toBeNull();
    expect(helloByNostr(c, { from: K_X, name: "Mallory", k })).toMatchObject({ ok: false });
  }
  expect(Cfg.contactByNpub(c, K_X)).toBeNull();
});

test("a join refused over a key conflict leaves the invite open", () => {
  const c = cfg();
  Cfg.addContact(c, { id: "U_SAM", name: "Sam", npub: K_SAM });
  const { k, code } = newInvite(c, { id: "U_SAM", name: "Sam" });
  // Another key for the same person: refused, and the invite must still be there.
  expect(helloByNostr(c, { from: K_X, name: "Sam", k, code })).toMatchObject({ ok: false });
  expect(Cfg.own(c.invitaciones, k)).toBeDefined();
  // The right key gets in, and only then is the invite spent.
  expect(helloByNostr(c, { from: K_SAM, name: "Sam", k, code })).toMatchObject({ ok: true });
  expect(Cfg.own(c.invitaciones, k)).toBeUndefined();
});
