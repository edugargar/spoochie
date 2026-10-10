import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanString, inviteMailto, readInvite, printedCode } from "../src/join.ts";
import { newKeys } from "../src/signing.ts";
import * as G from "../src/groups.ts";

/**
 * Until 0.10 `invite --to` needed the Slack bot token, and only Edu held it, so only Edu
 * could bring anyone in. These check that an invite needs no Slack at all: printed, or
 * opened in the inviter's own mail client.
 */

test("the mailto carries the subject and the whole text, encoded, with CRLF lines", () => {
  const url = inviteMailto("ana@example.com", "Edu", "line one & two?\n/spoochie:join eyJabc")!;
  expect(url.startsWith("mailto:ana@example.com?subject=")).toBe(true);
  const q = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  expect(q.get("subject")).toBe("Edu invited you to spoochie");
  expect(q.get("body")).toBe("line one & two?\r\n/spoochie:join eyJabc");
  // The text's own `&` and `?` do not split the query.
  expect([...q.keys()]).toEqual(["subject", "body"]);
});

test("an address that could rewrite the mailto is refused", () => {
  expect(inviteMailto("ana@example.com?body=other", "Edu", "x")).toBeNull();
  expect(inviteMailto("ana@example.com&cc=eve@evil.example.org", "Edu", "x")).toBeNull();
  expect(inviteMailto("ana @example.com", "Edu", "x")).toBeNull();
  expect(inviteMailto("U01234567", "Edu", "x")).toBeNull();
  expect(inviteMailto("ana+spoochie@mail.example.com", "Edu", "x")).toStartWith("mailto:ana+spoochie@mail.example.com?");
});

function home(extra: Record<string, unknown> = {}) {
  const h = mkdtempSync(join(tmpdir(), "sp-invite-"));
  mkdirSync(join(h, "sessions"), { recursive: true, mode: 0o700 });
  writeFileSync(join(h, "config.json"), JSON.stringify({ human: "Ana", guardian: false, transcript: false, ...extra }), { mode: 0o600 });
  return h;
}
function cli(h: string, args: string[]) {
  const r = spawnSync("bun", ["run", join(import.meta.dir, "..", "src", "cli.ts"), ...args], {
    env: { ...process.env, SPOOCHIE_HOME: h, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_OFFLINE: "1", SPOOCHIE_OPEN_CMD: "echo" }, encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const config = (h: string) => JSON.parse(readFileSync(join(h, "config.json"), "utf8"));

test("with no Slack at all, invite prints the line and does not mention Slack", () => {
  const h = home();
  const r = cli(h, ["invite", "--name", "Bea"]);
  expect(r.code).toBe(0);
  const inv = readInvite(cleanString(r.out)!);
  expect(inv?.n).toBe("Bea");
  // Without Slack the inviter is known by their Nostr key, which is what Bea's contact gets.
  expect(inv?.i?.id).toBe(`nostr:${config(h).nostr.pk}`);
  expect(r.out).not.toContain("Slack");
  expect(r.out).toContain("@bea");
});

test("--mail opens the mail client with the invite, and --to with an address means the same", () => {
  for (const flag of ["--mail", "--to"]) {
    const h = home();
    const r = cli(h, ["invite", "--name", "Bea", flag, "bea@example.com"]);
    expect(r.code).toBe(0);
    // SPOOCHIE_OPEN_CMD=echo prints the URL `open` would have been given.
    const url = r.out.split("\n").find(l => l.startsWith("mailto:"))!;
    expect(url).toStartWith("mailto:bea@example.com?subject=");
    const body = new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("body")!;
    const inv = readInvite(cleanString(body)!);
    expect(inv?.n).toBe("Bea");
    // The nonce in the mail is the one recorded on this side.
    expect(Object.keys(config(h).invitaciones)).toEqual([inv!.k!]);
    expect(r.out).toContain("ready: check it and press send");
  }
});

test("--to a Slack id without a bot of your own says what to do instead", () => {
  const r = cli(home(), ["invite", "--to", "U01234567", "--name", "Bea"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("there is none set up here");
  expect(r.err).toContain("--mail");
});

/** A config where Ana is in a group `equipo`, as admin or not. */
function withGroup(admin: boolean) {
  const keys = newKeys();
  // The CLI makes Ana's Nostr key once; the group is built on top of it.
  const h = home({ keys });
  expect(cli(h, ["nostr"]).code).toBe(0);
  const saved = config(h);
  const np = saved.nostr.pk as string;
  const made = G.create(saved, "equipo", { np, pk: keys.pub, priv: keys.priv, name: "Ana" });
  if (!made.ok) throw new Error(made.error);
  let roster = made.roster;
  if (!admin) {
    // Bea is the only admin: Ana is a plain member of a list Bea signed.
    const bea = newKeys(), beaNp = "b".repeat(64);
    roster = G.signRoster({ id: roster.id, name: "equipo", v: 2, owner: beaNp, admins: [beaNp], members: [...roster.members, { np: beaNp, pk: bea.pub, name: "Bea" }], by: beaNp }, bea.priv);
  }
  saved.grupos = { [roster.id]: roster };
  writeFileSync(join(h, "config.json"), JSON.stringify(saved), { mode: 0o600 });
  return { h, gid: roster.id };
}

test("an admin's invite into a group carries the group, and the nonce records it", () => {
  const { h, gid } = withGroup(true);
  const r = cli(h, ["invite", "--name", "Carla", "--group", "equipo"]);
  expect(r.code).toBe(0);
  const inv = readInvite(cleanString(r.out)!);
  expect(inv?.g).toEqual({ id: gid, name: "equipo" });
  expect(config(h).invitaciones[inv!.k!].grupo).toBe(gid);
  expect(r.out).toContain("the group equipo");
  // A group invite lets a key into every member's contacts: 72 hours, said on both sides.
  expect(r.out).toContain("This invite is good for 72 hours.");
  expect(r.err).toContain("it expires in 72 hours");
});

test("only an admin can invite into a group, and a group you are not in is named as such", () => {
  const { h } = withGroup(false);
  const r = cli(h, ["invite", "--name", "Carla", "--group", "equipo"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("only an admin of equipo can invite to it. Ask Bea");
  expect(config(h).invitaciones ?? {}).toEqual({});
  const r2 = cli(h, ["invite", "--group", "otro"]);
  expect(r2.code).toBe(1);
  expect(r2.err).toContain("you are not in a group called otro");
});

/**
 * The verification code (0.10). The line alone was a bearer credential for 30 days:
 * whoever read the mail or the chat first joined as the invited person. The code is
 * printed apart, on stderr, and goes in neither the line, the text nor the mail.
 */
const stored = (h: string) => Object.values(config(h).invitaciones as Record<string, { code: string }>)[0].code;
const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

test("invite prints the code apart from the text to send, and the text does not carry it", () => {
  const h = home();
  const r = cli(h, ["invite", "--name", "Bea"]);
  expect(r.code).toBe(0);
  const code = stored(h);
  expect(code).toMatch(/^\d{6}$/);
  expect(printedCode(r.err)).toBe(code);
  expect(r.err).toContain("never in the same message as the line");
  for (const s of [r.out, Buffer.from(cleanString(r.out)!, "base64url").toString("utf8")]) {
    expect(s).not.toContain(code);
    expect(s).not.toContain(spaced(code));
  }
  expect(readInvite(cleanString(r.out)!)?.c).toBe(1);
  // A direct invite keeps 30 days.
  expect(r.out).toContain("This invite is good for 30 days.");
  expect(r.err).toContain("it expires in 30 days");
});

test("with --mail the code is not in the mail", () => {
  const h = home();
  const r = cli(h, ["invite", "--name", "Bea", "--mail", "bea@example.com"]);
  expect(r.code).toBe(0);
  const code = stored(h);
  const url = r.out.split("\n").find(l => l.startsWith("mailto:"))!;
  const body = new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("body")!;
  expect(body).toContain("/spoochie:join ");
  expect(body).not.toContain(code);
  expect(body).not.toContain(spaced(code));
  expect(url).not.toContain(code);
  expect(printedCode(r.err)).toBe(code);
});

test("join stops before writing anything when a coded invite comes without --code", () => {
  const edu = home({ human: "Edu" });
  const line = cleanString(cli(edu, ["invite", "--name", "Bea"]).out)!;
  const bea = home({ human: "Bea" });
  const before = readFileSync(join(bea, "config.json"), "utf8");
  const r = cli(bea, ["join", line]);
  expect(r.code).toBe(3);
  expect(r.err).toContain("This invite needs its verification code");
  expect(r.err).toContain("--code 123456");
  // Nothing written: no contact for Edu, no Nostr key born.
  expect(readFileSync(join(bea, "config.json"), "utf8")).toBe(before);
  // A code that is not six digits is said, not sent.
  const bad = cli(bea, ["join", line, "--code", "12345"]);
  expect(bad.code).toBe(2);
  expect(bad.err).toContain("6 digits");
  expect(readFileSync(join(bea, "config.json"), "utf8")).toBe(before);
});
