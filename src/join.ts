import { ORIGIN } from "./origin.ts";
import { groupKey } from "./groups.ts";
import * as Cfg from "./config.ts";
import { normalCode } from "./keys.ts";

/** What travels in the invite. `u` is who it is for (so the join does not have to look
 *  itself up in Slack, which needs a scope the app may not have) and `i` is the inviter,
 *  so "@edu" resolves locally without calling Slack. */
export type Invite = {
  t?: string; u?: string; n?: string;
  /** Only when reading: the string carried a bot token (an invite from 0.9.7 or earlier
   *  made with --con-slack). Not stored; it is reported, because whoever sent it should
   *  know they handed out a team credential in a DM. */
  traiaToken?: boolean;
  /** Single-use nonce: the joiner's hello sends it back, and without it no key gets into
   *  the inviter's contacts (keys.ts). */
  k?: string;
  /** The inviter: Slack id (or "nostr:<pk>"), name, ed25519 key, Nostr key and relays. */
  i?: { id: string; name: string; pk?: string; np?: string; r?: string[] };
  /** The group the newcomer is invited into (groups.ts). Only a name and an id: the list
   *  of members comes later, signed by the admin, and the joiner believes nothing until then. */
  g?: { id: string; name: string };
  /** 1: the inviter (0.10+) holds a verification code for this invite and will refuse a
   *  hello without it. The code itself never travels here: whoever reads the line first
   *  must not be able to join as the invited person (keys.ts). */
  c?: 1;
};

/**
 * What goes inside an invite. Never a secret.
 *
 * The string is base64 JSON: anyone can open it with a decoder, and a teammate did on day
 * one and saw the app token. 0.9.7 took it out of the normal path and left `--con-slack`
 * to put it back in; a flag that hands out a whole-team credential in a DM is the same
 * leak, just on request. A newcomer does not need the token: their daemon talks
 * encrypted over the relays, and the DM notices come from the bot of whoever writes to
 * them.
 *
 * What is lost: someone joining today cannot talk to someone still on the Slack
 * transport from before 0.9. That person updates; the token does not travel.
 */
export function inviteData(x: { team?: string; dest: { id: string; name: string }; yo: Invite["i"]; k?: string }): Invite {
  return { t: x.team, u: x.dest.id, n: x.dest.name, i: x.yo, k: x.k };
}

export function createInvite(inv: Invite): string {
  return Buffer.from(JSON.stringify(inv)).toString("base64url");
}

/** What gets pasted is never the clean string. It can be the whole command
 *  ("spoochie join eyJ... --email x"), the plugin slash command ("/spoochie:join eyJ..."),
 *  Slack backticks, or the bare chunk. Look for the one token that can be a long
 *  base64url and ignore the rest. */
export function cleanString(input: string): string | null {
  const chunks = (input ?? "").replace(/[`'"]/g, " ").split(/\s+/).filter(Boolean);
  for (const t of chunks) {
    if (t.startsWith("--")) continue;
    if (/^[A-Za-z0-9_-]{40,}$/.test(t)) return t;
  }
  return null;
}

/** An invite is base64url JSON with the inviter's public keys. If it does not decode or
 *  carries no Nostr key, it is not an invite: say so, do not guess. A `b` from an old
 *  version is dropped here and reported: accepting a token that arrives in a pasted
 *  string is exactly what we stopped doing. */
export function readInvite(blob: string): Invite | null {
  try {
    const j = JSON.parse(Buffer.from(blob, "base64url").toString("utf8"));
    const hasNostr = typeof j?.i?.np === "string" && /^[0-9a-f]{64}$/.test(j.i.np);
    if (!hasNostr) return null;
    const inv: Invite = {};
    if (typeof j?.b === "string" && j.b) inv.traiaToken = true;
    if (typeof j.t === "string") inv.t = j.t;
    if (typeof j.u === "string" && /^[UW][A-Z0-9]{6,}$/.test(j.u)) inv.u = j.u;
    // The joiner's name, so they do not sign with their Mac username.
    if (typeof j.n === "string" && j.n.trim()) inv.n = j.n.trim().slice(0, 60);
    // The nonce. It was left out: `readInvite` did not copy it, so `join` sent the hello
    // with `k` undefined and on the other side `redeemInvite` returned null. So a
    // newcomer's hello always landed in "no valid invite and unknown key", and joining
    // over Nostr did not work: you had to add them by hand with --npub, which is the
    // fallback path, not the normal one. Both halves had tests and the seam between them
    // did not.
    if (typeof j.k === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(j.k)) inv.k = j.k;
    if (j.i && typeof j.i.id === "string" && typeof j.i.name === "string") {
      // The name ends up in the contacts, in the notices and in the notice headline.
      // Without a limit, the inviter chooses how much of the accepter's screen it takes.
      // 70, not 64: an inviter without Slack is `nostr:` plus 64 hex characters, and at 64
      // the joiner stored them under an id with the last 6 cut off, which is nobody's id.
      inv.i = { id: j.i.id.slice(0, 70), name: j.i.name.trim().slice(0, 60) };
      // The ed25519 key is the base64 of an SPKI: 44 characters. Any string used to get
      // pinned anyway, and from then on every signed envelope from that person came out
      // "mala" without anyone knowing why.
      if (typeof j.i.pk === "string" && /^[A-Za-z0-9+/]{40,100}={0,2}$/.test(j.i.pk)) inv.i.pk = j.i.pk;
      if (hasNostr) inv.i.np = j.i.np;
      if (Array.isArray(j.i.r)) inv.i.r = j.i.r.filter((x: unknown) => typeof x === "string" && /^wss?:\/\//.test(x)).slice(0, 8);
    }
    // The group goes into `grupoPendiente`, keyed by id, and its name is typed later after
    // `spoochie group`. A group that does not fit either shape is dropped, not trimmed: a
    // name trimmed into another group's name would point the joiner at the wrong one.
    if (j.g && typeof j.g.id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(j.g.id) && typeof j.g.name === "string" && j.g.name && groupKey(j.g.name) === j.g.name) {
      inv.g = { id: j.g.id, name: j.g.name };
    }
    if (j.c === 1) inv.c = 1;
    return inv;
  } catch { return null; }
}

/** The text the joiner receives, by mail, DM or anything else. It carries everything they
 *  have to do, in order, with the string already inside: nothing to ask for separately. */
export function inviteText(blob: string, who: string, o: { repo?: string; group?: string; expires?: string } = {}): string {
  const repo = o.repo ?? ORIGIN;
  const handle = who.toLowerCase().replace(/\s+/g, "");
  return [
    `${who} invites you to spoochie: a tunnel between your Claude Code session and theirs.`,
    ...(o.group ? [`You are also invited to the group ${o.group}: once you are in, everyone in it is in your contacts.`] : []),
    `Nobody writes on your machine and no tunnel opens unless you accept.`,
    `The string below only carries ${who}'s public keys and relays. There is no password inside.`,
    ``,
    `You do not need to install anything first:`,
    `1. In Claude Code:  /plugin marketplace add ${repo}`,
    `2. Then:            /plugin install spoochie@${repo.split("/")[0]}`,
    `3. Restart Claude Code (the first time takes a few seconds: it downloads what it needs).`,
    `4. Paste this into Claude Code, all of it:`,
    `/spoochie:join ${blob}`,
    `5. Your Claude asks for a 6-digit code. ${who} tells it to you separately (in person, by voice or in another chat); it is not in this message on purpose.`,
    ...(o.expires ? [`This invite is good for ${o.expires}. After that, ask ${who} for a new one.`] : []),
    ``,
    `Your Claude will tell you when you are in. To try it, ask: "open a spoochie with @${handle} and ask them what this is".`,
  ].join("\n");
}

/**
 * The verification code as the joiner gives it: `--code 123456`, `--code 123-456`,
 * `--code=123456`, or `--code 123 456` unquoted, which the shell splits into two words.
 * Undefined: no `--code` at all. Null: there was one and it is not six digits.
 */
export function codeArg(args: string[]): string | null | undefined {
  const i = args.findIndex(a => a === "--code" || a.startsWith("--code="));
  if (i < 0) return undefined;
  let s = args[i].startsWith("--code=") ? args[i].slice("--code=".length) : "";
  for (let j = i + 1; j < args.length && s.replace(/\D/g, "").length < 6 && /^[\d-]+$/.test(args[j]); j++) s += args[j];
  return normalCode(s);
}

/** The line `spoochie invite` prints with the code, and the parse that reads it back
 *  (scripts/real-test.ts). Kept together so the test cannot drift from the output. */
export const codeLine = (name: string | undefined, code: string) =>
  `Verification code${name ? ` for ${name}` : ""}: ${code.slice(0, 3)} ${code.slice(3)}`;
export function printedCode(out: string): string | null {
  const m = out.match(/^Verification code[^:\n]*:\s*(\d{3})[ -]?(\d{3})\s*$/m);
  return m ? m[1] + m[2] : null;
}

/** An address the mail client can take as is. Anything with `?`, `&` or spaces would let
 *  the address rewrite the subject or the body of the mailto it goes into. */
export const looksLikeMail = (s: string) => /^[^\s@?&#%<>"]+@[^\s@?&#%<>".]+(\.[^\s@?&#%<>".]+)+$/.test(s);

/**
 * The mailto: that opens the invite in the inviter's own mail client. No mail service and
 * no credential: the person sees the mail and presses send. Lines go as CRLF, which is
 * what RFC 6068 asks for inside a body.
 */
export function inviteMailto(to: string, who: string, text: string): string | null {
  if (!looksLikeMail(to)) return null;
  const q = (s: string) => encodeURIComponent(s.replace(/\r?\n/g, "\r\n"));
  return `mailto:${to}?subject=${q(`${who} invited you to spoochie`)}&body=${q(text)}`;
}

/**
 * What joining writes in the joiner's config, before any network. Kept apart from the
 * CLI so a test can check it without a daemon or relays.
 *
 * - The inviter becomes a contact with `directo: true`: they were met through an invite,
 *   so leaving a group shared with them never takes them away (groups.ts).
 * - An invite into a group leaves `grupoPendiente`: the first list for that group is only
 *   believed from the admin the invite named, signed with the key pinned just now.
 */
export function applyInvite(c: Cfg.Config, inv: Invite, o: { user?: string; name?: string; username: string; now?: number }): { userId?: string } {
  // A Slack id is optional: without it there are no Slack DMs from other people's bots,
  // and that is all. Your own notices go through your own webhook (`spoochie slack webhook`).
  const userId = o.user ?? inv.u;
  if (userId && !c.slack?.botToken) c.slack = { ...c.slack, userId } as Cfg.Config["slack"];
  // The name: the one from --name, the one the inviter put in, and failing that the
  // system user (which in the first real test showed up as the machine's user all over the thread).
  if (!c.human || c.human === o.username) c.human = o.name ?? inv.n ?? c.human ?? o.username;
  if (inv.i) {
    Cfg.addContact(c, { id: inv.i.id, name: inv.i.name, pk: inv.i.pk, npub: inv.i.np, relays: inv.i.r });
    const x = Cfg.contactById(c, inv.i.id) as { directo?: boolean } | null;
    if (x) x.directo = true;
  }
  if (inv.g && inv.i?.np) {
    c.grupoPendiente = { ...(c.grupoPendiente ?? {}), [inv.g.id]: { name: inv.g.name, admin: inv.i.np, at: o.now ?? Date.now() } };
  }
  return { userId };
}
