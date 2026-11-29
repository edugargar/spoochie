/**
 * Who can put a Nostr key in your contacts, and when.
 *
 * A "hola" used to count on its own. One arriving over Nostr said "I am Slack user U_SAM,
 * here is my key" and the contacts believed it; one arriving over Slack came unsigned and
 * anyone with the bot token could write it. With your npub (public, it is in every
 * invite) and a teammate's Slack id, a stranger on the internet replaced that teammate's
 * key and your next spoochies, encrypted and all, went to them. Reviewed on 07-09 after
 * the token-in-the-invite issue.
 *
 * Now:
 * - A key already in your contacts is never replaced by a hello. It is changed by hand
 *   (`spoochie contacts --forget-key`), and the attempt goes to the log.
 * - A hello over Nostr only counts with the nonce of an unredeemed invite of yours, and it
 *   is bound to what YOU wrote down when inviting (id and name), not to what the hello
 *   says. Without a nonce, it is only accepted from a key already in your contacts
 *   (a relay change).
 * - Since 0.10 the nonce is not enough either: the hello has to carry the invite's
 *   verification code, which the inviter says by another channel (`newInvite`).
 * - A hello over Slack only counts signed with the ed25519 key already pinned for that id
 *   ("ok"), or from an id already in your contacts with no pinned key ("nueva").
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import * as Cfg from "./config.ts";
import type { Verdict } from "./signing.ts";

export const INVITE_EXPIRES_MS = 30 * 24 * 3600 * 1000;
/** A group invite lets a key into every member's contacts, not only the inviter's, so it
 *  lives 72 hours: long enough to say the code and paste the line, short enough that a
 *  line forgotten in a mailbox stops being a way into the whole group. */
export const GROUP_INVITE_EXPIRES_MS = 72 * 3600 * 1000;

/** How long a pending invite lives, and the same said for a person. */
export const inviteLifetime = (grupo?: string) => grupo ? GROUP_INVITE_EXPIRES_MS : INVITE_EXPIRES_MS;
export const inviteLifetimeText = (grupo?: string) => grupo ? "72 hours" : "30 days";

/** What `invitaciones` holds per nonce, plus the verification code (0.10) and how many
 *  wrong codes it has taken. Typed here because config.ts declares the older shape. */
type Pending = NonNullable<Cfg.Config["invitaciones"]>[string] & { code?: string; tries?: number };
const pending = (c: Cfg.Config) => (c.invitaciones ?? {}) as Record<string, Pending>;

/** Wrong codes an invite takes before it is deleted: a 6-digit code then gives a guesser
 *  3 chances in a million, and the real person room for two typos. */
export const MAX_CODE_TRIES = 3;

/** Six digits from the system CSPRNG. The code is what makes the line useless to whoever
 *  reads it first, so nothing else in the invite may hint at it. */
export function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * Records a pending invite and returns its nonce, which goes inside the line, and its
 * verification code, which never does.
 *
 * Up to 0.10 the line alone was enough: whoever read it first (a forwarded mail, a chat
 * someone else scrolls) joined as the invited person, and since the nonce is single use
 * the real person's join then failed. The code travels by another channel (voice, a
 * different chat) and the hello has to carry it.
 */
export function newInvite(c: Cfg.Config, dest: { id?: string; name?: string; grupo?: string }, now = Date.now()): { k: string; code: string } {
  const k = randomBytes(16).toString("base64url");
  const code = newCode();
  prune(c, now);
  const p: Pending = { id: dest.id, name: dest.name, at: now, ...(dest.grupo ? { grupo: dest.grupo } : {}), code, tries: 0 };
  c.invitaciones = { ...(c.invitaciones ?? {}), [k]: p };
  return { k, code };
}

/** Only digits count, so "123 456" and "123-456" are the same code. Null if it is not six. */
export function normalCode(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const d = s.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(d) ? d : null;
}

/** Constant time: both sides are hashed first, so the compare never depends on where the
 *  first wrong digit is, nor on the length of what the hello sent. */
function sameCode(stored: string, given: unknown): boolean {
  const g = normalCode(given);
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(stored), h(g ?? "")) && g !== null;
}

/** Redeems a nonce: returns what was recorded when inviting and deletes it. Null if it is
 *  not valid. It does not look at the code: `helloByNostr` checks that before redeeming. */
export function redeemInvite(c: Cfg.Config, k: string | undefined, now = Date.now(), spend = true): { id?: string; name?: string; grupo?: string } | null {
  if (!k || !Cfg.own(c.invitaciones, k)) return null;
  prune(c, now);
  const inv = Cfg.own(c.invitaciones, k);
  if (!inv) return null;
  if (spend) delete c.invitaciones![k];
  return { id: inv.id, name: inv.name, ...(inv.grupo ? { grupo: inv.grupo } : {}) };
}

function prune(c: Cfg.Config, now: number) {
  for (const [k, v] of Object.entries(c.invitaciones ?? {})) if (now - v.at > inviteLifetime(v.grupo)) delete c.invitaciones![k];
}

export type Binding = "nueva" | "igual" | "conflicto";

/** Gives a contact the key if they had none; if they had another, leaves it and says so. */
export function bindKey(c: Cfg.Config, p: { id: string; name: string; npub: string; relays?: string[] }): Binding {
  const byId = Cfg.contactById(c, p.id) as { npub?: string } | null;
  if (byId?.npub && byId.npub !== p.npub) return "conflicto";
  const byKey = Cfg.contactByNpub(c, p.npub);
  if (byKey && byKey.id !== p.id) return "conflicto";
  const same = byId?.npub === p.npub;
  Cfg.addContact(c, { id: p.id, name: p.name, npub: p.npub, relays: p.relays });
  return same ? "igual" : "nueva";
}

/** `grupo`: the invite that let this hello in was for that group (groups.ts); the daemon adds them to it. */
/** `changed`: the refusal wrote to the config (a wrong code counted, or the invite deleted),
 *  so the caller saves even though nobody got in. */
/** `noCode`: the invite needs a code and the hello carried none, which is a joiner older than
 *  0.10. Their own screen said the join worked, so the inviter is the one who has to be told. */
export type Decision = { ok: true; id: string; name: string; vinculo: Binding; grupo?: string } | { ok: false; motivo: string; changed?: boolean; noCode?: boolean };

/** A hello arriving over Nostr: `from` is the key that signed the seal (that part is trustworthy). */
export function helloByNostr(c: Cfg.Config, x: { from: string; name: string; k?: string; relays?: string[]; code?: unknown }, now = Date.now()): Decision {
  prune(c, now);
  const p = Cfg.own(pending(c), x.k);
  // An invite made with a code only lets in a hello that carries it. The motivo goes to
  // the daemon log and to desconocidos.json, so it names the invite and never the code.
  if (p?.code) {
    const who = p.name ?? p.id ?? "someone";
    // No code at all is a joiner older than 0.10: refused, but not counted, so an old
    // client retrying does not burn the invite, and a guesser learns nothing from it.
    if (x.code === undefined || x.code === null) return { ok: false, noCode: true, motivo: `the hello for ${who}'s invite carried no verification code (a joiner older than 0.10?); the invite is still open` };
    if (!sameCode(p.code, x.code)) {
      p.tries = (p.tries ?? 0) + 1;
      if (p.tries >= MAX_CODE_TRIES) {
        delete c.invitaciones![x.k!];
        return { ok: false, changed: true, motivo: `wrong verification code for ${who}'s invite, ${p.tries} times: the invite is deleted, make a new one` };
      }
      // The nonce is not spent: the real person can still join with the right code.
      return { ok: false, changed: true, motivo: `wrong verification code for ${who}'s invite (${p.tries} of ${MAX_CODE_TRIES}); the invite is still open` };
    }
  }
  // Looked at, not spent yet: a join refused below over a key conflict leaves the invite
  // open, so the real person can still use it once the conflict is sorted out.
  const inv = redeemInvite(c, x.k, now, false);
  const known = Cfg.contactByNpub(c, x.from);
  if (!inv && !known) return { ok: false, motivo: "no valid invite and unknown key" };
  const id = inv?.id ?? known?.id ?? `nostr:${x.from}`;
  const name = inv?.name ?? known?.name ?? x.name;
  const binding = bindKey(c, { id, name, npub: x.from, relays: x.relays });
  if (binding === "conflicto") return { ok: false, motivo: `${name} already has another key; not replacing it${inv ? "; the invite is still open" : ""}` };
  if (inv) delete c.invitaciones![x.k!];
  // Whoever came in through an invite was met directly: a group removal does not take them away.
  if (inv) (Cfg.contactByNpub(c, x.from) as { directo?: boolean } | null ?? {} as { directo?: boolean }).directo = true;
  return { ok: true, id, name, vinculo: binding, ...(inv?.grupo ? { grupo: inv.grupo } : {}) };
}

/** A hello arriving over Slack: `from` is the Slack id the envelope claims, and it only counts if signed. */
export function helloBySlack(c: Cfg.Config, x: { from: string; name: string; np: string; relays?: string[]; verdict: Verdict }): Decision {
  const known = Cfg.contactById(c, x.from);
  if (x.verdict === "mala" || x.verdict === "sin-firma") return { ok: false, motivo: `hello from ${x.from} ${x.verdict === "mala" ? "with a signature that is not theirs" : "unsigned"}` };
  if (x.verdict === "nueva" && !known) return { ok: false, motivo: `hello from an id that is not in your contacts (${x.from})` };
  const name = known?.name ?? x.name;
  const binding = bindKey(c, { id: x.from, name, npub: x.np, relays: x.relays });
  if (binding === "conflicto") return { ok: false, motivo: `${name} already has another key; not replacing it` };
  return { ok: true, id: x.from, name, vinculo: binding };
}

/**
 * An incoming signing key rotation.
 *
 * Only accepted if the envelope was signed with the key ALREADY pinned for that id
 * ("ok"). "nueva" does not count: that would be someone we knew nothing about debuting
 * with a key change, which is exactly what we do not want.
 */
export function incomingRotation(c: Cfg.Config, from: string, newPk: string, verdict: Verdict): { ok: false; reason: string } | { ok: true; name: string; before: string } {
  if (verdict !== "ok") return { ok: false, reason: `the rotation signature does not match the pinned key (${verdict})` };
  const x = Cfg.contactById(c, from);
  if (!x?.pk) return { ok: false, reason: "there was no key pinned for that id" };
  if (!/^[A-Za-z0-9+/=]{20,}$/.test(newPk)) return { ok: false, reason: "the new key does not look like a key" };
  if (x.pk === newPk) return { ok: false, reason: "the new key is the same one already pinned" };
  const before = x.pk;
  Cfg.addContact(c, { id: x.id, name: x.name, pk: newPk });
  return { ok: true, name: x.name, before };
}
