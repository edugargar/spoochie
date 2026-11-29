import { expect, test, afterAll } from "bun:test";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasta, plazo } from "./wait.ts";
import * as G from "../src/groups.ts";
import { newInvite } from "../src/keys.ts";
import { newKeys } from "../src/signing.ts";
import { myKeys, NostrBridge, filePool } from "../src/nostr.ts";

/**
 * Three real daemons on a shared directory for relays. Edu makes a group and invites
 * Kim and Bea, who never met. Each says hello with Edu's group invite; Edu's daemon puts
 * them in the roster and sends it round. At the end Kim opens a spoochie with @bea and
 * it reaches her, with a line in her own Slack.
 */
const BASE = mkdtempSync(join(tmpdir(), "sp-3m-"));
const HOME = { edu: join(BASE, "edu"), kim: join(BASE, "kim"), bea: join(BASE, "bea") };
const NOSTR = join(BASE, "relays");
const RELAYS = ["wss://x"];

function fakeInbox(name: string) {
  const sock = join(mkdtempSync(join(tmpdir(), `sp-${name}-`)), "s.sock");
  const got: string[] = [];
  const server = net.createServer(c => {
    let buf = "";
    c.on("data", d => { buf += d.toString(); let i: number; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const f = JSON.parse(line); if (f.type === "user") got.push(f.message.content); } catch {} } });
  });
  server.listen(sock);
  return { sock, got, server };
}
function rpc(home: string, req: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection({ path: join(home, "daemon.sock") });
    let buf = "";
    c.on("error", reject);
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", d => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); } });
  });
}
// Empty until that daemon writes it: Kim's daemon writes its config only when the roster
// lands, and a poll that threw on the missing file failed the test on macOS CI (PR #30).
const config = (home: string) => { try { return JSON.parse(readFileSync(join(home, "config.json"), "utf8")); } catch (e: any) { if (e?.code === "ENOENT") return {}; throw e; } };
const contactOf = (home: string, np: string) => Object.values(config(home).contacts ?? {}).find((x: any) => x.npub === np) as any;

const person = (name: string) => { const n = myKeys({} as any), k = newKeys(); return { name, np: n.pk, sk: n.sk, pk: k.pub, priv: k.priv }; };
const EDU = person("Edu"), KIM = person("Kim"), BEA = person("Bea");

const inbox = { kim: fakeInbox("3ma"), bea: fakeInbox("3mb") };
const slackPosts: string[] = [];
const fakeSlack = Bun.serve({ port: 0, async fetch(req) { slackPosts.push((await req.json() as { text: string }).text); return new Response("ok"); } });
const daemons: ChildProcess[] = [];
afterAll(() => { for (const d of daemons) d.kill(); inbox.kim.server.close(); inbox.bea.server.close(); fakeSlack.stop(true); });

function write(home: string, c: object, session?: { id: string; sock: string }) {
  mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "threads"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.json"), JSON.stringify(c), { mode: 0o600 });
  if (session) writeFileSync(join(home, "sessions", `${session.id}.json`), JSON.stringify({ sessionId: session.id, name: `repo-${session.id}`, cwd: home, socket: session.sock, token: "t", pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
}
const base = (p: typeof EDU) => ({ guardian: false, transcript: false, aparte: false, human: p.name, nostr: { sk: p.sk, pk: p.np, relays: RELAYS }, keys: { pub: p.pk, priv: p.priv } });

test("three machines: a group invite makes two strangers contacts, and one opens a spoochie with the other", async () => {
  // Edu: the group, and two group invites. What `spoochie group create` and `invite --group` leave.
  const edu: any = base(EDU);
  const made = G.create(edu, "equipo", EDU);
  if (!made.ok) throw new Error(made.error);
  const gid = made.roster.id;
  const kKim = newInvite(edu, { name: "Kim", grupo: gid });
  const kBea = newInvite(edu, { name: "Bea", grupo: gid });
  write(HOME.edu, edu);

  // Kim and Bea: what `join` leaves. Edu as a direct contact with both keys, the group pending from Edu.
  for (const [p, home, sess] of [[KIM, HOME.kim, inbox.kim], [BEA, HOME.bea, inbox.bea]] as const) {
    write(home, {
      ...base(p),
      contacts: { edu: { id: `nostr:${EDU.np}`, name: "Edu", pk: EDU.pk, npub: EDU.np, relays: RELAYS, directo: true } },
      grupoPendiente: { [gid]: { name: "equipo", admin: EDU.np, at: Date.now() } },
      ...(p === BEA ? { avisos: { slackWebhook: `http://127.0.0.1:${fakeSlack.port}/hook` } } : {}),
    }, { id: p.name.toLowerCase(), sock: sess.sock });
  }
  for (const home of Object.values(HOME)) {
    daemons.push(spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], { env: { ...process.env, SPOOCHIE_HOME: home, SPOOCHIE_NOSTR_DIR: NOSTR, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_WINDOW: "background" }, stdio: "ignore" }));
  }
  expect(await hasta(() => Object.values(HOME).every(h => existsSync(join(h, "daemon.sock"))))).toBe(true);

  // Before anything: Kim and Bea do not know each other.
  expect(contactOf(HOME.kim, BEA.np)).toBeUndefined();
  expect((await rpc(HOME.kim, { op: "open", sessionId: "kim", to: "@bea", subject: "x", body: "x" })).ok).toBe(false);

  // Someone who read Kim's line first says hello with it and a guessed code. Edu's daemon
  // refuses it and writes the try down; Kim's nonce is still good.
  const EVE = person("Eve");
  const wrong = kKim.code === "000000" ? "000001" : "000000";
  const eve = new NostrBridge(EVE.sk, EVE.np, RELAYS, { onMessage: async () => {}, onRemoteAccept: async () => {}, onClose: async () => {}, onHello: async () => {}, log: () => {} }, filePool(NOSTR));
  expect(await eve.hello(EDU.np, RELAYS, "Kim", undefined, kKim.k, EVE.pk, wrong)).toBe(true);
  eve.close();
  expect(await hasta(() => config(HOME.edu).invitaciones?.[kKim.k]?.tries === 1, 15_000)).toBe(true);
  expect(contactOf(HOME.edu, EVE.np)).toBeUndefined();
  expect(readFileSync(join(HOME.edu, "daemon.log"), "utf8")).toContain("wrong verification code for Kim's invite (1 of 3)");

  // Both hellos at once, as `join` sends them: name, relays, the nonce, the signing key and the code.
  for (const [p, k] of [[KIM, kKim], [BEA, kBea]] as const) {
    const b = new NostrBridge(p.sk, p.np, RELAYS, { onMessage: async () => {}, onRemoteAccept: async () => {}, onClose: async () => {}, onHello: async () => {}, log: () => {} }, filePool(NOSTR));
    expect(await b.hello(EDU.np, RELAYS, p.name, undefined, k.k, p.pk, k.code)).toBe(true);
    b.close();
  }

  // Edu's daemon puts both in the roster: v3, three members, signed by Edu.
  expect(await hasta(() => config(HOME.edu).grupos?.[gid]?.v === 3, 15_000)).toBe(true);
  const v3 = config(HOME.edu).grupos[gid] as G.Roster;
  expect(v3.members.map(m => m.name).sort()).toEqual(["Bea", "Edu", "Kim"]);
  expect(G.checkRoster(v3, EDU.pk)).toBe(true);
  expect(contactOf(HOME.edu, KIM.np)).toMatchObject({ pk: KIM.pk, directo: true, grupos: [gid] });

  // The rosters arrive: Kim has Bea, Bea has Kim, each with the other's signing key.
  expect(await hasta(() => contactOf(HOME.kim, BEA.np)?.pk === BEA.pk && contactOf(HOME.bea, KIM.np)?.pk === KIM.pk, 15_000)).toBe(true);
  expect(config(HOME.kim).grupos[gid].v).toBe(3);
  expect(config(HOME.kim).grupoPendiente?.[gid]).toBeUndefined();
  expect(contactOf(HOME.kim, BEA.np)).toMatchObject({ id: `nostr:${BEA.np}`, name: "Bea", grupos: [gid] });
  expect(contactOf(HOME.kim, BEA.np).directo).toBeUndefined();

  // Kim opens a spoochie with @bea. It reaches Bea's session, and her own Slack.
  const open = await rpc(HOME.kim, { op: "open", sessionId: "kim", to: "@bea", subject: "the deploy", body: "is staging yours today?" });
  expect(open.ok).toBe(true);
  expect(await hasta(() => inbox.bea.got.some(x => x.includes(`spoochie accept ${open.id}`) && x.includes("is staging yours today?")))).toBe(true);
  expect(await hasta(() => slackPosts.length > 0)).toBe(true);
  expect(slackPosts).toEqual([`Kim opened a spoochie with you: "the deploy". It is waiting in your Claude Code session.`]);

  // Bea accepts and Kim finds out: the tunnel works both ways.
  expect((await rpc(HOME.bea, { op: "accept", sessionId: "bea", id: open.id, by: "Bea", here: true })).ok).toBe(true);
  expect(await hasta(() => inbox.kim.got.some(x => x.includes("accepted the tunnel")))).toBe(true);

  const eduLog = readFileSync(join(HOME.edu, "daemon.log"), "utf8");
  expect(eduLog).toContain("Kim added to equipo");
  expect(eduLog).toContain("Bea added to equipo");
  // Nor does any verification code, right or guessed.
  // As a word: six digits can turn up inside a hex key or an epoch by chance.
  for (const h of Object.values(HOME)) for (const code of [kKim.code, kBea.code, wrong]) expect(readFileSync(join(h, "daemon.log"), "utf8")).not.toMatch(new RegExp(`(?<![0-9A-Za-z])${code}(?![0-9A-Za-z])`));
  // The webhook URL never reaches a log.
  for (const h of Object.values(HOME)) expect(readFileSync(join(h, "daemon.log"), "utf8")).not.toContain(`127.0.0.1:${fakeSlack.port}`);
}, plazo(60_000));
