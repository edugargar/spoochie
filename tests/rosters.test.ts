import { expect, test, afterAll } from "bun:test";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Cfg from "../src/config.ts";
import * as G from "../src/groups.ts";
import * as R from "../src/rosters.ts";
import { newKeys } from "../src/signing.ts";
import { myKeys, open } from "../src/nostr.ts";
import { helloByNostr, newInvite } from "../src/keys.ts";
import { until, deadline } from "./wait.ts";

const person = (name: string) => { const n = myKeys({} as any), k = newKeys(); return { np: n.pk, sk: n.sk, pk: k.pub, priv: k.priv, name }; };
type P = ReturnType<typeof person>;
const cfgOf = (p: P): Cfg.Config => ({ guardian: false, transcript: false, human: p.name, nostr: { sk: p.sk, pk: p.np, relays: ["wss://mine"] }, keys: { pub: p.pk, priv: p.priv } } as Cfg.Config);
const logs: unknown[][] = [];
const log = (...a: unknown[]) => { logs.push(a); };
const said = (s: string) => logs.some(l => l.join(" ").includes(s));

test("an admin's daemon puts an invited newcomer in the roster with the key their hello carried, and only then", () => {
  const edu = person("Edu"), kim = person("Kim"), bea = person("Bea");
  const c = cfgOf(edu);
  const made = G.create(c, "team", edu);
  if (!made.ok) throw new Error(made.error);
  const gid = made.roster.id;

  // Kim comes in with a group invite and his key: he is in v2, and the roster goes to him.
  const { k: kA, code: cA } = newInvite(c, { name: "Kim", group: gid });
  const dA = helloByNostr(c, { from: kim.np, name: "Kim", k: kA, code: cA, relays: ["wss://kim"] });
  const a = R.admitFromHello(c, dA, kim.np, { spk: kim.pk, relays: ["wss://kim"] }, log)!;
  expect(a.roster.v).toBe(2);
  expect(a.roster.members.find(m => m.np === kim.np)).toEqual({ np: kim.np, pk: kim.pk, name: "Kim", r: ["wss://kim"] });
  expect(a.to.map(m => m.np)).toEqual([kim.np]);
  expect(G.checkRoster(a.roster, edu.pk)).toBe(true);
  // His key is now pinned on Edu's side too, and he stays a direct contact.
  expect(Cfg.contactByNpub(c, kim.np)).toMatchObject({ pk: kim.pk, direct: true, groups: [gid] });

  // Bea joins with an older spoochie that sends no key: a contact, not a member.
  const { k: kB, code: cB } = newInvite(c, { name: "Bea", group: gid });
  const dB = helloByNostr(c, { from: bea.np, name: "Bea", k: kB, code: cB });
  expect(R.admitFromHello(c, dB, bea.np, {}, log)).toBeNull();
  expect(said("sent no signing key")).toBe(true);
  expect(c.groups![gid].v).toBe(2);
  expect(Cfg.contactByNpub(c, bea.np)).toBeTruthy();

  // A plain invite with no group touches no group.
  const { k: kX, code: cX } = newInvite(c, { name: "Xavi" });
  const xavi = person("Xavi");
  expect(R.admitFromHello(c, helloByNostr(c, { from: xavi.np, name: "Xavi", k: kX, code: cX }), xavi.np, { spk: xavi.pk }, log)).toBeNull();
  expect(c.groups![gid].members.length).toBe(2);
});

test("an invite for a group I no longer administer adds a contact and no member", () => {
  const edu = person("Edu"), ana = person("Ana"), kim = person("Kim");
  const c = cfgOf(edu);
  const made = G.create(c, "team", edu);
  if (!made.ok) throw new Error(made.error);
  const gid = made.roster.id;
  const { k, code } = newInvite(c, { name: "Kim", group: gid });
  // Meanwhile Edu handed the group to Ana and stepped down.
  G.change(c, gid, edu, G.addMember({ np: ana.np, pk: ana.pk, name: "Ana" }));
  // The owner hands the group over before stepping down; demoting himself first is refused.
  for (const edit of [G.setAdmin(ana.np, true), G.setOwner(ana.np), G.setAdmin(edu.np, false)]) {
    const r = G.change(c, gid, edu, edit);
    if (!r.ok) throw new Error(r.error);
  }
  const d = helloByNostr(c, { from: kim.np, name: "Kim", k, code });
  expect(d.ok).toBe(true);
  expect(R.admitFromHello(c, d, kim.np, { spk: kim.pk }, log)).toBeNull();
  expect(said("no longer administer")).toBe(true);
});

test("a roster that arrives is judged, stored and its contacts usable; a refused one changes nothing", () => {
  const edu = person("Edu"), kim = person("Kim"), bea = person("Bea");
  const e = cfgOf(edu);
  const made = G.create(e, "team", edu);
  if (!made.ok) throw new Error(made.error);
  const gid = made.roster.id;
  G.change(e, gid, edu, G.addMember({ np: kim.np, pk: kim.pk, name: "Kim" }));
  const v3 = G.change(e, gid, edu, G.addMember({ np: bea.np, pk: bea.pk, name: "Bea" }));
  if (!v3.ok) throw new Error(v3.error);

  // Kim's machine, as join leaves it.
  const a = cfgOf(kim);
  Cfg.addContact(a, { id: `nostr:${edu.np}`, name: "Edu", pk: edu.pk, npub: edu.np });
  a.pendingGroups = { [gid]: { name: "team", admin: edu.np, at: 0 } };
  Cfg.save(a);

  // Sealed by Bea, who is not the admin: refused, nothing written.
  expect(R.receive(JSON.stringify(v3.roster), bea.np, log)).toMatchObject({ ok: false });
  expect(Cfg.load().groups?.[gid]).toBeUndefined();
  expect(said("refused: the seal and the signature name different people")).toBe(true);

  expect(R.receive("{not json", edu.np, log)).toBeNull();
  expect(said("does not parse")).toBe(true);

  expect(R.receive(JSON.stringify(v3.roster), edu.np, log)).toMatchObject({ ok: true });
  const after = Cfg.load();
  expect(after.groups?.[gid]?.v).toBe(3);
  expect(Cfg.contactByNpub(after, bea.np)).toMatchObject({ pk: bea.pk, name: "Bea" });
  expect(said("added: Bea")).toBe(true);
});

test("the daily resend: an admin resends the current roster to each member once a day, and not to itself", async () => {
  const edu = person("Edu"), kim = person("Kim"), bea = person("Bea");
  const c = cfgOf(edu);
  const made = G.create(c, "daily", edu);
  if (!made.ok) throw new Error(made.error);
  const gid = made.roster.id;
  G.change(c, gid, edu, G.addMember({ np: kim.np, pk: kim.pk, name: "Kim", r: ["wss://kim"] }));
  G.change(c, gid, edu, G.addMember({ np: bea.np, pk: bea.pk, name: "Bea" }));
  // A group where Edu is only a member: not his to resend.
  const ana = person("Ana");
  const other = cfgOf(ana);
  const theirs = G.create(other, "foreign", ana);
  if (!theirs.ok) throw new Error(theirs.error);
  const withEdu = G.change(other, theirs.roster.id, ana, G.addMember({ np: edu.np, pk: edu.pk, name: "Edu" }));
  if (!withEdu.ok) throw new Error(withEdu.error);
  c.groups![theirs.roster.id] = withEdu.roster;
  Cfg.save(c);

  const sent: { to: string; relays: string[]; v: number; gid: string }[] = [];
  let fail = false;
  const send: R.Send = async (to, relays, r) => { if (fail) return false; sent.push({ to, relays, v: r.v, gid: r.id }); return true; };
  const t0 = 1_800_000_000_000;

  expect(await R.resendDue(send, log, t0)).toBe(2);
  expect(sent.map(s => s.to).sort()).toEqual([kim.np, bea.np].sort());
  expect(sent.every(s => s.gid === gid && s.v === 3)).toBe(true);
  expect(sent.find(s => s.to === kim.np)!.relays).toEqual(["wss://kim"]);

  // An hour later, and just short of a day: nothing.
  expect(await R.resendDue(send, log, t0 + 3600_000)).toBe(0);
  expect(await R.resendDue(send, log, t0 + R.RESEND_EVERY_MS - 1)).toBe(0);
  // A failed send is not written down: it is due again on the next check.
  fail = true;
  expect(await R.resendDue(send, log, t0 + R.RESEND_EVERY_MS)).toBe(0);
  fail = false;
  expect(await R.resendDue(send, log, t0 + R.RESEND_EVERY_MS + 1)).toBe(2);
  // A roster sent because of a change counts as today's.
  await R.sendTo(c.groups![gid], [{ np: kim.np }], send, log, t0 + 3 * R.RESEND_EVERY_MS);
  sent.length = 0;
  expect(await R.resendDue(send, log, t0 + 3 * R.RESEND_EVERY_MS + 1)).toBe(1);
  expect(sent.map(s => s.to)).toEqual([bea.np]);
});

test("a list goes to many members at once, so one slow relay does not hold up the rest", async () => {
  // Each send can wait 8 s for a relay that never answers. One by one, 30 members took 30
  // waits; the CLI's 15 s gave up after two while the daemon was still sending.
  const roster = { id: "g".repeat(22), name: "team", v: 1 } as unknown as G.Roster;
  const to = Array.from({ length: 30 }, (_, i) => ({ np: i.toString(16).padStart(64, "0") }));
  let inFlight = 0, most = 0;
  const send: R.Send = async () => { inFlight++; most = Math.max(most, inFlight); await new Promise(r => setTimeout(r, 40)); inFlight--; return true; };
  const t = Date.now();
  expect(await R.sendTo(roster, to, send, () => {})).toBe(30);
  expect(Date.now() - t).toBeLessThan(30 * 40 / 2);
  expect(most).toBe(10);
});

// The rpc op, on a real daemon: what the CLI calls after a change.
const daemons: ChildProcess[] = [];
afterAll(() => { for (const d of daemons) d.kill(); });

function rpc(home: string, req: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection({ path: join(home, "daemon.sock") });
    let buf = "";
    c.on("error", reject);
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", d => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); } });
  });
}

test("rpc group-send sends the stored roster to each one asked, including someone no longer in it", async () => {
  const base = mkdtempSync(join(tmpdir(), "sp-gsend-"));
  const home = join(base, "edu"), relays = join(base, "relays");
  const edu = person("Edu"), kim = person("Kim"), bea = person("Bea");
  const c = cfgOf(edu);
  const made = G.create(c, "team", edu);
  if (!made.ok) throw new Error(made.error);
  const gid = made.roster.id;
  G.change(c, gid, edu, G.addMember({ np: kim.np, pk: kim.pk, name: "Kim" }));
  // Bea was removed: she is in no roster and no contact, but must learn it.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.json"), JSON.stringify(c), { mode: 0o600 });
  const d = spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], { env: { ...process.env, SPOOCHIE_HOME: home, SPOOCHIE_NOSTR_DIR: relays, SPOOCHIE_NOTICE: "terminal" }, stdio: "ignore" });
  daemons.push(d);
  expect(await until(() => existsSync(join(home, "daemon.sock")))).toBe(true);

  expect(await rpc(home, { op: "group-send", gid: "nope", to: [] })).toMatchObject({ ok: false });
  expect(await rpc(home, { op: "group-send", gid })).toMatchObject({ ok: false });
  const r = await rpc(home, { op: "group-send", gid, to: [{ np: kim.np }, { np: bea.np, r: ["wss://bea"] }, { np: "not a key" }] });
  expect(r).toEqual({ ok: true, sent: 2 });

  // Both wraps are on the "relays", each opens only for its person, and carries v2.
  const opened = (sk: string) => readdirSync(relays).map(f => open(JSON.parse(readFileSync(join(relays, f), "utf8")), sk)).filter(Boolean);
  for (const p of [kim, bea]) {
    const got = opened(p.sk);
    expect(got.length).toBe(1);
    expect(got[0]!.envelope.kind).toBe("grupo");
    expect(G.parseRoster(got[0]!.text)?.v).toBe(2);
  }
  expect(readFileSync(join(home, "daemon.log"), "utf8")).toContain("team v2 sent to Kim ok");
}, deadline(20_000));

test("a member whose new roster failed to go out is due on the next check, not a day after the last one that went", async () => {
  const edu = person("Edu"), kim = person("Kim");
  const c = cfgOf(edu);
  const made = G.create(c, "retry", edu);
  if (!made.ok) throw new Error(made.error);
  const gid = made.roster.id;
  const v2 = G.change(c, gid, edu, G.addMember({ np: kim.np, pk: kim.pk, name: "Kim" }));
  if (!v2.ok) throw new Error(v2.error);
  Cfg.save(c);
  const t0 = 1_900_000_000_000;
  let fail = false;
  const sent: { to: string; v: number }[] = [];
  const send: R.Send = async (to, _relays, r) => { if (fail) return false; sent.push({ to, v: r.v }); return true; };

  // v2 reaches Kim. Then a change to v3 fails to go out to her.
  expect(await R.sendTo(v2.roster, [{ np: kim.np }], send, log, t0)).toBe(1);
  const bea = person("Bea");
  const v3 = G.change(c, gid, edu, G.addMember({ np: bea.np, pk: bea.pk, name: "Bea" }));
  if (!v3.ok) throw new Error(v3.error);
  Cfg.save(c);
  fail = true;
  expect(await R.sendTo(v3.roster, [{ np: kim.np }], send, log, t0 + 60_000)).toBe(0);
  fail = false;
  // Ten minutes later the daemon's check sends v3 to Kim again.
  sent.length = 0;
  await R.resendDue(send, log, t0 + 11 * 60_000);
  expect(sent).toContainEqual({ to: kim.np, v: v3.roster.v });
});
