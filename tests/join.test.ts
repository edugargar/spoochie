import { test, expect } from "bun:test";
import { newKeys } from "../src/signing.ts";
import { cleanString, readInvite, createInvite, inviteData, codeArg, codeLine, printedCode } from "../src/join.ts";

// An invite is worth the inviter's public keys, not any secret.
const ME = { id: "U0EDU001", name: "Edu", np: "a".repeat(64) };
const blob = Buffer.from(JSON.stringify({ t: "Equipo", i: ME })).toString("base64url");

test("the string is pulled out of the whole pasted command", () => {
  expect(cleanString(`spoochie join ${blob} --email ana@example.com`)).toBe(blob);
});

test("the string is pulled out of the plugin slash command and Slack backticks", () => {
  expect(cleanString("/spoochie:join `" + blob + "`")).toBe(blob);
});

test("the bare string works as is", () => {
  expect(cleanString(blob)).toBe(blob);
});

test("with no string, none is made up", () => {
  expect(cleanString("spoochie join --email ana@example.com")).toBeNull();
  expect(cleanString("")).toBeNull();
});

test("a long flag is not mistaken for the string", () => {
  expect(cleanString(`--${"x".repeat(60)} ${blob}`)).toBe(blob);
});

test("the invite carries the inviter's key, and no secret", () => {
  expect(readInvite(blob)?.i?.np).toBe("a".repeat(64));
  expect(readInvite(blob)?.t).toBe("Equipo");
  expect(Buffer.from(blob, "base64url").toString()).not.toContain("xoxb-");
});

test("what is not an invite does not get through", () => {
  expect(readInvite("not-base64-of-anything")).toBeNull();
  expect(readInvite(Buffer.from(JSON.stringify({ t: "Equipo" })).toString("base64url"))).toBeNull();
  // A bare token no longer makes a string valid: with no Nostr key it is not an invite.
  expect(readInvite(Buffer.from(JSON.stringify({ b: "xoxb-" + "z".repeat(40) })).toString("base64url"))).toBeNull();
});

import { inviteText } from "../src/join.ts";
import * as Cfg from "../src/config.ts";

test("an addressed invite carries who it is for and who invites, and survives pasting", () => {
  const blob = createInvite({ t: "Equipo", u: "U0SAM001", n: "Sam", i: ME });
  const read = readInvite(cleanString(inviteText(blob, "Edu"))!);
  expect(read?.u).toBe("U0SAM001");
  expect(read?.n).toBe("Sam");
  expect(read?.i).toEqual({ id: "U0EDU001", name: "Edu", np: "a".repeat(64) });
});

test("a recipient that does not look like a Slack id is ignored", () => {
  const blob = createInvite({ i: ME, u: "../etc" as any });
  expect(readInvite(blob)?.u).toBeUndefined();
});

test("the DM carries the four steps and the whole string", () => {
  const blob = createInvite({ i: ME });
  const t = inviteText(blob, "Edu");
  expect(t).toContain("/plugin marketplace add edugargar/spoochie");
  expect(t).toContain("/plugin install spoochie@edugargar");
  expect(t).toContain(`/spoochie:join ${blob}`);
});

test("the contacts resolve @name ignoring case and spaces", () => {
  const c: Cfg.Config = { guardian: true, transcript: false };
  Cfg.addContact(c, { id: "U0EDU001", name: "Edu Garcia" });
  expect(Cfg.contact(c, "edugarcia")?.id).toBe("U0EDU001");
  expect(Cfg.contact(c, "EduGarcia")?.id).toBe("U0EDU001");
  expect(Cfg.contact(c, "sam")).toBeNull();
});

test("there is no way to put the bot token in an invite", async () => {
  const { inviteData, createInvite, readInvite, inviteText } = await import("../src/join.ts");
  const yo = { id: "U0EDU001", name: "Edu", np: "a".repeat(64), r: ["wss://x"] };
  const inv = inviteData({ team: "Equipo", dest: { id: "U0SAM001", name: "Sam" }, yo });
  expect(inv.u).toBe("U0SAM001");
  expect(inv.i?.np).toBe("a".repeat(64));
  // Anyone can open the string with a base64 decoder: there is no token inside, and no
  // flag is left that puts it back. There used to be one: --con-slack.
  const blob = createInvite(inv);
  const inside = Buffer.from(blob, "base64url").toString();
  expect(inside).not.toContain("xoxb-");
  expect(inside).not.toContain("xoxp-");
  expect(JSON.parse(inside).b).toBeUndefined();
  expect(readInvite(blob)?.u).toBe("U0SAM001");
  expect(inviteText(blob, "Edu")).toContain("There is no password inside");
  expect(inviteText(blob, "Edu")).not.toContain("token");
});

test("an old invite with a token inside is read, but the token is dropped and reported", async () => {
  const { createInvite, readInvite } = await import("../src/join.ts");
  // What `spoochie invite --con-slack` sent up to 0.9.8.
  const old = createInvite({ t: "Equipo", u: "U0SAM001", i: ME, ...({ b: "xoxb-" + "z".repeat(40) } as any) });
  const read = readInvite(old);
  expect(read?.u).toBe("U0SAM001");
  expect(read?.traiaToken).toBe(true);
  expect(JSON.stringify(read)).not.toContain("xoxb-");
});

/**
 * The seam between the two halves of the join.
 *
 * The single-use nonce had its tests (`keys.test.ts`) and the string had its own, but
 * nobody tested the whole trip: `readInvite` did not copy `k`, so `join` sent the hello
 * with the nonce undefined and on the other side `redeemInvite` returned null. A
 * newcomer's hello always landed in "no valid invite and unknown key" and joining over
 * Nostr did not work: you had to add them by hand with `--npub`, which is the fallback
 * path, not the normal one.
 */
test("the nonce survives the whole trip: recorded on invite, carried in the string, and redeemed", async () => {
  const { newInvite, redeemInvite } = await import("../src/keys.ts");
  const c: any = {};
  const { k } = newInvite(c, { id: "U_SAM", name: "Sam" }, 1000);

  const blob = createInvite(inviteData({
    team: "Equipo", dest: { id: "U_SAM", name: "Sam" },
    yo: { id: "U_EDU", name: "Edu", np: "a".repeat(64), r: ["wss://uno"] }, k,
  }));
  const read = readInvite(blob);
  expect(read?.k).toBe(k);
  // And with that nonce, the inviter recognises who is joining.
  expect(redeemInvite(c, read!.k, 2000)).toEqual({ id: "U_SAM", name: "Sam" });
});

test("what comes in the string has a shape and a size, or it does not get in", () => {
  const base = (i: any) => readInvite(createInvite({ i: { np: "b".repeat(64), ...i } } as any));
  // The name ends up in the contacts and in the notice headline: the inviter does not choose how much room it takes.
  expect(base({ id: "U1", name: "N".repeat(5000) })?.i?.name.length).toBe(60);
  // The ed25519 key is an SPKI in base64. Any string used to get pinned anyway, and from
  // then on every signed envelope from that person came out "mala" without anyone knowing why.
  expect(base({ id: "U1", name: "x", pk: "not a key" })?.i?.pk).toBeUndefined();
  expect(base({ id: "U1", name: "x", pk: newKeys().pub })?.i?.pk).toBeString();
  // And a nonce that does not look like a nonce does not travel either.
  expect(readInvite(createInvite({ k: "short", i: { id: "U1", name: "x", np: "b".repeat(64) } } as any))?.k).toBeUndefined();
});

/**
 * An invite into a group carries the group's id and name, nothing else. The joiner keeps
 * them in `grupoPendiente` and believes the member list only when the admin signs it.
 */
test("an invite into a group carries its id and name, and they survive pasting", () => {
  const blob = createInvite({ i: ME, n: "Bea", g: { id: "q3V0abcdEFGH_-12", name: "equipo" } });
  const read = readInvite(cleanString(inviteText(blob, "Edu", { group: "equipo" }))!);
  expect(read?.g).toEqual({ id: "q3V0abcdEFGH_-12", name: "equipo" });
  expect(inviteText(blob, "Edu", { group: "equipo" })).toContain("the group equipo");
});

test("a group that does not fit the shape is dropped, not trimmed into another", () => {
  const g = (x: any) => readInvite(createInvite({ i: ME, g: x } as any))?.g;
  expect(g({ id: "short", name: "equipo" })).toBeUndefined();
  expect(g({ id: "q3V0abcdEFGH", name: "Equipo Uno" })).toBeUndefined();
  expect(g({ id: "q3V0abcdEFGH", name: "" })).toBeUndefined();
  expect(g({ id: "../../etc/passwd", name: "equipo" })).toBeUndefined();
  expect(g({ id: "q3V0abcdEFGH", name: "equipo" })).toEqual({ id: "q3V0abcdEFGH", name: "equipo" });
  // And an invite without a group reads as before.
  expect(readInvite(createInvite({ i: ME }))?.g).toBeUndefined();
});

test("joining with a group leaves it pending on the inviter, who becomes a direct contact", async () => {
  const { applyInvite } = await import("../src/join.ts");
  const c: Cfg.Config = { guardian: true, transcript: false };
  const inv = readInvite(createInvite({ n: "Bea", i: { id: `nostr:${"a".repeat(64)}`, name: "Edu", np: "a".repeat(64) }, g: { id: "q3V0abcdEFGH", name: "equipo" } }))!;
  const r = applyInvite(c, inv, { username: "bea-mac", now: 5000 });
  // Only that admin can send the first list (groups.ts: judge).
  expect(c.grupoPendiente).toEqual({ q3V0abcdEFGH: { name: "equipo", admin: "a".repeat(64), at: 5000 } });
  const edu = Cfg.contactByNpub(c, "a".repeat(64)) as any;
  expect(edu.id).toBe(`nostr:${"a".repeat(64)}`);
  expect(edu.directo).toBe(true);
  expect(c.human).toBe("Bea");
  // No Slack id anywhere, and none needed.
  expect(r.userId).toBeUndefined();
  expect(c.slack).toBeUndefined();
});

test("joining without a group leaves nothing pending, and a Slack id is kept only when given", async () => {
  const { applyInvite } = await import("../src/join.ts");
  const c: Cfg.Config = { guardian: true, transcript: false };
  const inv = readInvite(createInvite({ i: ME }))!;
  expect(applyInvite(c, inv, { user: "U0BEA001", username: "bea" }).userId).toBe("U0BEA001");
  expect(c.grupoPendiente).toBeUndefined();
  expect(c.slack?.userId).toBe("U0BEA001");
  expect((Cfg.contactById(c, "U0EDU001") as any).directo).toBe(true);
});

test("an inviter without Slack keeps their whole nostr: id", () => {
  const id = `nostr:${"c".repeat(64)}`;
  expect(readInvite(createInvite({ i: { id, name: "Edu", np: "c".repeat(64) } }))?.i?.id).toBe(id);
});

test("the invite text no longer asks for a Slack id", () => {
  expect(inviteText(createInvite({ i: ME }), "Edu")).not.toContain("Slack");
});

/**
 * The verification code (0.10). The line used to be enough to join as the invited person,
 * so whoever read it first got in. The code never travels with it.
 */
// That the real code is in neither the line, the printed text nor the mail is checked on
// the CLI's own output, in invite.test.ts: only there is the code known.
test("the line says a code is needed, and the text tells the joiner it comes apart", () => {
  const b = createInvite({ n: "Bea", i: ME, k: "k".repeat(22), c: 1 });
  expect(readInvite(b)?.c).toBe(1);
  // An invite from before 0.10 asks for nothing.
  expect(readInvite(blob)?.c).toBeUndefined();
  expect(inviteText(b, "Edu", { group: "equipo" })).toContain("asks for a 6-digit code. Edu tells it to you separately");
});

test("the code is read however the joiner types it", () => {
  expect(codeArg(["eyJ", "--code", "123456"])).toBe("123456");
  expect(codeArg(["eyJ", "--code", "123-456"])).toBe("123456");
  // Unquoted, the shell splits it in two words.
  expect(codeArg(["eyJ", "--code", "123", "456", "--name", "Bea"])).toBe("123456");
  expect(codeArg(["eyJ", "--code=123 456"])).toBe("123456");
  expect(codeArg(["eyJ"])).toBeUndefined();
  expect(codeArg(["eyJ", "--code"])).toBeNull();
  expect(codeArg(["eyJ", "--code", "12345"])).toBeNull();
  expect(codeArg(["eyJ", "--code", "abcdef"])).toBeNull();
  // The next word is the invite, not more digits.
  expect(codeArg(["--code", "123", "eyJhbGciOiJIUzI1NiJ9"])).toBeNull();
});

test("what invite prints for the code is what the real test reads back", () => {
  expect(printedCode(`some text\n\n${codeLine("Bea", "048213")}\nTell it to Bea...`)).toBe("048213");
  expect(printedCode(codeLine(undefined, "999000"))).toBe("999000");
  expect(printedCode("Verification code for Bea: 12 3456")).toBeNull();
  expect(printedCode("no code here: 123 456")).toBeNull();
});
