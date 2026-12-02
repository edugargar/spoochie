import { expect, test } from "bun:test";
import { wrapEnvelope, open, NostrBridge, myKeys, type Pool } from "../src/nostr.ts";
import * as Cfg from "../src/config.ts";
import * as G from "../src/groups.ts";
import { newKeys } from "../src/signing.ts";

const keys = () => myKeys({ guardian: false, transcript: false } as any);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function memoryPool() {
  const published: { relays: string[]; ev: any }[] = [];
  let deliver: ((ev: any) => void) | null = null;
  const pool: Pool = {
    publish(relays, ev) { published.push({ relays, ev }); return relays.map(() => Promise.resolve()); },
    subscribe(_r, _f, cb) { deliver = cb.onevent; return { close() { deliver = null; } }; },
  };
  return { pool, published, inject: (ev: any) => deliver?.(ev) };
}

function bridge(k: { sk: string; pk: string }, pool: Pool) {
  const got = { rosters: [] as { from: string; text: string }[], strangers: [] as string[], logs: [] as unknown[][], messages: 0 };
  const b = new NostrBridge(k.sk, k.pk, ["wss://mine"], {
    onMessage: async () => { got.messages++; }, onRemoteAccept: async () => {}, onClose: async () => {}, onHello: async () => {},
    onStranger: async from => { got.strangers.push(from); },
    onRoster: async (from, text) => { got.rosters.push({ from, text }); },
    log: (...a) => { got.logs.push(a); },
  }, pool, { publishWaitMs: 50 });
  return { b, got };
}

function roster(adminNp: string): G.Roster {
  const k = newKeys();
  const c = { guardian: false, transcript: false } as Cfg.Config;
  const made = G.create(c, "team", { np: adminNp, pk: k.pub, priv: k.priv, name: "Edu" });
  if (!made.ok) throw new Error(made.error);
  return made.roster;
}

test("a roster goes out as a grupo envelope with the group's id, to their relays and mine, and opens as the roster", async () => {
  const edu = keys(), kim = keys();
  const { pool, published } = memoryPool();
  const { b } = bridge(edu, pool);
  const r = roster(edu.pk);
  expect(await b.sendRoster(kim.pk, ["wss://kim"], r)).toBe(true);
  expect(published.length).toBe(1);
  expect(published[0].relays.sort()).toEqual(["wss://kim", "wss://mine"]);
  const o = open(published[0].ev, kim.sk)!;
  expect(o.envelope).toMatchObject({ v: 1, id: r.id, kind: "grupo" });
  expect(G.parseRoster(o.text)).toEqual(r);
});

test("a grupo envelope from a contact reaches onRoster; from a stranger it is dropped and logged, with no stranger notice", async () => {
  const edu = keys(), kim = keys(), mallory = keys();
  const c = Cfg.load();
  Cfg.addContact(c, { id: `nostr:${edu.pk}`, name: "Edu", npub: edu.pk });
  Cfg.save(c);
  const { pool, inject } = memoryPool();
  const { b, got } = bridge(kim, pool);
  b.listen();

  const fromEdu = roster(edu.pk);
  inject(wrapEnvelope(edu.sk, kim.pk, { v: 1, id: fromEdu.id, kind: "grupo" }, JSON.stringify(fromEdu)).wrap);
  await sleep(50);
  expect(got.rosters).toEqual([{ from: edu.pk, text: JSON.stringify(fromEdu) }]);

  const fromMallory = roster(mallory.pk);
  inject(wrapEnvelope(mallory.sk, kim.pk, { v: 1, id: fromMallory.id, kind: "grupo" }, JSON.stringify(fromMallory)).wrap);
  await sleep(50);
  expect(got.rosters.length).toBe(1);
  expect(got.strangers).toEqual([]);
  expect(got.logs.some(l => String(l[1]).includes("group list from a key not in the contacts; dropped"))).toBe(true);
  // Nothing from either one became a thread or a message.
  expect(got.messages).toBe(0);
  b.close();
});

test("the join hello carries the joiner's signing key when given, and leaves the field out when not", async () => {
  const kim = keys(), edu = keys();
  const { pool, published } = memoryPool();
  const { b } = bridge(kim, pool);
  const spk = newKeys().pub;
  await b.hello(edu.pk, ["wss://edu"], "Kim", "k".repeat(22), spk);
  await b.hello(edu.pk, ["wss://edu"], "Kim", "k".repeat(22));
  expect(open(published[0].ev, edu.sk)!.envelope.spk).toBe(spk);
  expect("spk" in open(published[1].ev, edu.sk)!.envelope).toBe(false);
  // The verification code rides inside the wrap, which only the inviter's key opens.
  await b.hello(edu.pk, ["wss://edu"], "Kim", "k".repeat(22), spk, "482913");
  expect(open(published[2].ev, edu.sk)!.envelope.code).toBe("482913");
  expect(JSON.stringify(published[2].ev)).not.toContain("482913");
  expect("code" in open(published[0].ev, edu.sk)!.envelope).toBe(false);
});

/** "grupo" and "hola" are wire names kept for 0.9.x and 0.10 peers. This side still sends
 *  them; it also takes the English names a protocol v2 peer will send. */
test("a roster sent as kind \"group\", and a hello sent as kind \"hello\", are taken like the Spanish ones", async () => {
  const edu = keys(), kim = keys(), ana = keys();
  const c = Cfg.load();
  Cfg.addContact(c, { id: `nostr:${edu.pk}`, name: "Edu", npub: edu.pk });
  Cfg.save(c);
  const { pool, inject } = memoryPool();
  const hellos: string[] = [];
  const got = { rosters: [] as string[] };
  const b = new NostrBridge(kim.sk, kim.pk, ["wss://mine"], {
    onMessage: async () => {}, onRemoteAccept: async () => {}, onClose: async () => {},
    onHello: async (from: string) => { hellos.push(from); },
    onRoster: async (from: string) => { got.rosters.push(from); }, log: () => {},
  } as any, pool);
  b.listen();
  const r = roster(edu.pk);
  inject(wrapEnvelope(edu.sk, kim.pk, { v: 1, id: r.id, kind: "group" }, JSON.stringify(r)).wrap);
  inject(wrapEnvelope(ana.sk, kim.pk, { v: 1, id: "hello", kind: "hello", fromName: "Ana" }, "Ana").wrap);
  await sleep(50);
  expect(got.rosters).toEqual([edu.pk]);
  expect(hellos).toEqual([ana.pk]);
  b.close();
});

test("the log says which relay refused a publish and why, even when another one took it", async () => {
  const edu = keys(), kim = keys();
  const pool: Pool = {
    publish: relays => relays.map(u => u === "wss://kim" ? Promise.reject(new Error("Policy violated and pubkey is not in our web of trust.")) : Promise.resolve()),
    subscribe: () => ({ close() {} }),
  };
  const { b, got } = bridge(edu, pool);
  expect(await b.sendRoster(kim.pk, ["wss://kim", "wss://other"], roster(edu.pk))).toBe(true);
  await sleep(10);
  const line = got.logs.map(l => l.join(" ")).find(l => l.includes("publish"));
  expect(line).toContain("2/3 relays took it");
  expect(line).toContain("kim: Policy violated and pubkey is not in our web of trust.");
});

test("with an organization's relays pinned, a wrap goes only there, not to the relays a contact names", async () => {
  // Found in the review of 2026-12-01: the policy set where this machine listens, but
  // deliver() still published to whatever relays the contact or the envelope named.
  const { writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const file = join(process.env.SPOOCHIE_HOME!, "pinned-policy.json");
  writeFileSync(file, JSON.stringify({ relays: ["wss://relay.example.org"] }));
  const before = process.env.SPOOCHIE_POLICY;
  process.env.SPOOCHIE_POLICY = file;
  try {
    const edu = keys(), kim = keys();
    const { pool, published } = memoryPool();
    const { b } = bridge(edu, pool);
    expect(await b.sendRoster(kim.pk, ["wss://kims-own.example.net"], roster(edu.pk))).toBe(true);
    expect(published[0].relays).toEqual(["wss://relay.example.org"]);
  } finally {
    process.env.SPOOCHIE_POLICY = before;
    rmSync(file, { force: true });
  }
});

test("a relay URL the parser rejects, or a relay list that is not a list, does not stop a send", async () => {
  // Found in the review of 2026-12-01: `wss://[` passed the roster's check and made
  // nostr-tools throw inside deliver(), which aborted every later group's roster send.
  const edu = keys(), kim = keys();
  const { pool, published } = memoryPool();
  const { b } = bridge(edu, pool);
  expect(await b.sendRoster(kim.pk, ["wss://[", "not a url", "wss://kim"], roster(edu.pk))).toBe(true);
  expect(published[0].relays.sort()).toEqual(["wss://kim", "wss://mine"]);
  // Not a list: no relay of theirs is known, so it goes to mine, as with an empty list.
  expect(await b.sendRoster(kim.pk, "wss://kim" as unknown as string[], roster(edu.pk))).toBe(true);
  expect(published[1].relays).toEqual(["wss://mine"]);
});
