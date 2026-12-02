import { expect, test } from "bun:test";
import { deadline } from "./wait.ts";
import net from "node:net";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newKeys } from "../src/signing.ts";
import * as G from "../src/groups.ts";

/**
 * `spoochie group`: the admin's side of groups.ts. Each test is a fresh SPOOCHIE_HOME,
 * and where the daemon matters a fake one on the socket records what it was asked to send.
 */
const CLI = join(import.meta.dir, "..", "src", "cli.ts");

async function cli(h: string, args: string[]) {
  // Async, not spawnSync: the fake daemon below lives in this process and has to answer.
  const p = Bun.spawn(["bun", "run", CLI, ...args], {
    env: { ...process.env, SPOOCHIE_HOME: h, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_OFFLINE: "1" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
const config = (h: string) => JSON.parse(readFileSync(join(h, "config.json"), "utf8"));
const put = (h: string, c: unknown) => writeFileSync(join(h, "config.json"), JSON.stringify(c), { mode: 0o600 });

async function home() {
  const h = mkdtempSync(join(tmpdir(), "sp-group-"));
  mkdirSync(join(h, "sessions"), { recursive: true, mode: 0o700 });
  put(h, { human: "Ana", guardian: false, transcript: false, keys: newKeys() });
  // The CLI makes Ana's Nostr key, as it would on a real first run.
  expect((await cli(h, ["nostr"])).code).toBe(0);
  return h;
}

/** Ana's group `team` with Bea in it, built and signed the way the CLI does it. */
async function withBea() {
  const h = await home();
  const c = config(h);
  const me = { np: c.nostr.pk, pk: c.keys.pub, priv: c.keys.priv, name: "Ana" };
  const made = G.create(c, "team", me);
  if (!made.ok) throw new Error(made.error);
  const bea = { np: "b".repeat(64), pk: newKeys().pub, name: "Bea", r: ["wss://bea.example"] };
  const r = G.change(c, made.roster.id, me, G.addMember(bea));
  if (!r.ok) throw new Error(r.error);
  put(h, c);
  return { h, gid: made.roster.id, me, bea };
}

/** A daemon that only answers group-send, and remembers the requests. */
function fakeDaemon(h: string) {
  const asked: any[] = [];
  const server = net.createServer(s => s.on("data", d => {
    const req = JSON.parse(d.toString().split("\n")[0]);
    asked.push(req);
    s.end(JSON.stringify(req.op === "group-send" ? { ok: true, sent: req.to.length } : { ok: true }) + "\n");
  }));
  return new Promise<{ asked: any[]; close: () => void }>(res => server.listen(join(h, "daemon.sock"), () => res({ asked, close: () => server.close() })));
}

test("create makes me the only admin, and list shows it; `grupo` is the same command", async () => {
  const h = await home();
  const r = await cli(h, ["group", "create", "Team"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Group team created");
  expect(r.out).toContain("spoochie invite --group team");
  const g = Object.values(config(h).groups)[0] as G.Roster;
  expect(g.name).toBe("team");
  expect(g.admins).toEqual([config(h).nostr.pk]);
  expect(G.checkRoster(g, config(h).keys.pub)).toBe(true);
  const list = await cli(h, ["group", "list"]);
  expect(list.out).toBe("team  v1  1 member\n  Ana (you, admin, owner)\n");
  expect((await cli(h, ["grupo", "list"])).out).toBe(list.out);
  // A second group with the same name is refused.
  expect((await cli(h, ["group", "create", "team"])).code).toBe(1);
});

test("remove takes Bea out, signs the next version, drops her as a contact, and asks the daemon to send it to her", async () => {
  const { h, gid, me, bea } = await withBea();
  expect(config(h).contacts.bea.npub).toBe(bea.np);
  const d = await fakeDaemon(h);
  try {
    const r = await cli(h, ["group", "remove", "team", "@bea"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Bea is out of team (v3).");
    expect(r.out).toContain("Sent the new list to 1 person.");
    // Bea gets the list that removes her: that is how her machine learns it.
    expect(d.asked).toEqual([{ op: "group-send", gid, to: [{ np: bea.np, r: bea.r }] }]);
  } finally { d.close(); }
  const g = config(h).groups[gid] as G.Roster;
  expect(g.v).toBe(3);
  expect(g.members.map(m => m.np)).toEqual([me.np]);
  expect(G.checkRoster(g, me.pk)).toBe(true);
  expect(config(h).contacts?.bea).toBeUndefined();
});

test("with no daemon running the change is kept and the list waits for it", async () => {
  const { h, gid, bea } = await withBea();
  const r = await cli(h, ["group", "admin", "team", "@bea"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Bea is now an admin of team (v3).");
  expect(r.out).toContain("The daemon is not running");
  expect(config(h).groups[gid].admins).toContain(bea.np);
  const off = await cli(h, ["group", "admin", "team", "@bea", "--off"]);
  expect(off.out).toContain("Bea is no longer an admin of team (v4).");
  expect(config(h).groups[gid].admins).not.toContain(bea.np);
});

test("the last admin cannot step down, and nobody outside the group can be named", async () => {
  const { h } = await withBea();
  const r = await cli(h, ["group", "admin", "team", "@ana", "--off"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("a group needs at least one admin");
  const nobody = await cli(h, ["group", "remove", "team", "@carla"]);
  expect(nobody.code).toBe(1);
  expect(nobody.err).toContain("nobody called @carla is in team");
  expect((await cli(h, ["group", "remove", "other", "@bea"])).err).toContain("you are not in a group called other");
});

test("contacts says which groups each contact came through", async () => {
  const { h } = await withBea();
  const r = await cli(h, ["contacts"]);
  expect(r.code).toBe(0);
  expect(r.out.split("\n").find(l => l.startsWith("@bea"))).toEndWith("groups: team");
});

test("leaving as the only admin asks first; then the group and the contacts it brought go", async () => {
  const { h, gid } = await withBea();
  const ask = await cli(h, ["group", "leave", "team"]);
  expect(ask.code).toBe(1);
  expect(ask.err).toContain("You are the only admin of team");
  expect(config(h).groups[gid]).toBeDefined();
  const r = await cli(h, ["group", "leave", "team", "--yes"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("No longer contacts (you only knew them through team): Bea.");
  expect(config(h).groups[gid]).toBeUndefined();
  expect(config(h).contacts?.bea).toBeUndefined();
});

test("owner hands the group to an admin; after it Ana cannot demote or remove Bea, and is told who can", async () => {
  const { h, gid, me, bea } = await withBea();
  const notAdmin = await cli(h, ["group", "owner", "team", "@bea"]);
  expect(notAdmin.code).toBe(1);
  expect(notAdmin.err).toContain("a group can only be handed to someone who is already an admin");
  expect((await cli(h, ["group", "admin", "team", "@bea"])).code).toBe(0);
  const r = await cli(h, ["group", "owner", "team", "@bea"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Bea now owns team (v4). You stay an admin, one Bea can demote.");
  const g = config(h).groups[gid] as G.Roster;
  expect(g.owner).toBe(bea.np);
  expect(G.checkRoster(g, me.pk)).toBe(true);
  // Members list in key order, so the lines are checked one by one.
  const list = (await cli(h, ["group", "list"])).out.split("\n");
  expect(list).toContain("  Ana (you, admin)");
  expect(list).toContain("  Bea (admin, owner)");
  for (const args of [["admin", "team", "@bea", "--off"], ["remove", "team", "@bea"]]) {
    const no = await cli(h, ["group", ...args]);
    expect(no.code).toBe(1);
    expect(no.err).toContain("Bea owns team, and the owner stays a member and an admin");
  }
  expect((await cli(h, ["group", "owner", "team", "@ana"])).err).toContain("only Bea, the owner of team, can hand it to someone else");
  expect(config(h).groups[gid].v).toBe(4);
});

test("a second admin cannot demote another admin, and the message names the owner", async () => {
  // Bea owns the list Ana holds, and Carla is an admin next to Ana: what Bea's machine would sign.
  const { h, gid, me, bea } = await withBea();
  const c = config(h);
  const beaKeys = newKeys(), carla = { np: "c".repeat(64), pk: newKeys().pub, name: "Carla" };
  const held = c.groups[gid] as G.Roster;
  c.groups[gid] = G.signRoster({ ...held, v: held.v + 1, owner: bea.np, admins: [me.np, bea.np, carla.np],
    members: [...held.members.map(m => m.np === bea.np ? { ...m, pk: beaKeys.pub } : m), carla], by: bea.np }, beaKeys.priv);
  put(h, c);
  const r = await cli(h, ["group", "admin", "team", "@carla", "--off"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("only Bea, the owner of team, can remove an admin or take their admin away");
  // Stepping down herself is Ana's to do.
  expect((await cli(h, ["group", "admin", "team", "@ana", "--off"])).code).toBe(0);
});

test("leaving as the owner with other admins asks first", async () => {
  const { h, gid } = await withBea();
  expect((await cli(h, ["group", "admin", "team", "@bea"])).code).toBe(0);
  const ask = await cli(h, ["group", "leave", "team"]);
  expect(ask.code).toBe(1);
  expect(ask.err).toContain("You own team: after you leave, nobody can remove or demote an admin.");
  expect(ask.err).toContain("spoochie group owner team @person");
  expect(config(h).groups[gid]).toBeDefined();
});

test("two groups with one name: list shows each id, and the name alone is refused with them", async () => {
  // Found in the review of 2026-12-01: `leave team` took whichever "team" came first.
  const { h, gid } = await withBea();
  const c = config(h);
  const other = { ...c.groups[gid], id: "someone-elses-team" };
  c.groups[other.id] = other;
  put(h, c);
  const list = await cli(h, ["group", "list"]);
  expect(list.out).toContain(`team  (id ${gid})`);
  expect(list.out).toContain("team  (id someone-elses-team)");
  const r = await cli(h, ["group", "leave", "team"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("2 of your groups are called team");
  expect(Object.keys(config(h).groups).sort()).toEqual([gid, other.id].sort());
}, deadline(30_000));
