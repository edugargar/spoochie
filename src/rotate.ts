/**
 * `spoochie rotate`: new keys, and a new invite for every contact.
 *
 * 0.11 announced a new key through the Slack bot, and that went with Slack in 0.12. An
 * announcement signed with the old key cannot be the answer over Nostr: rotating is what
 * you do when the old key may be stolen, and whoever stole it can announce a key of their
 * own just as well. So each contact gets an invite again, with its 6-digit code told by
 * another channel, exactly like the first time. Decided by Eduardo on 2026-12-02.
 *
 * The invite says which key it replaces (`x` in join.ts), signed with the old ed25519 key,
 * so the contact's join updates the entry it has for you, keeping your name there, the
 * trust level and the repos you were allowed into without a dialog, instead of adding a
 * second "edu-3f2a". Without that signature the join refuses: an invite that only claims
 * to replace someone would let anyone take over their entry.
 *
 * Groups are not rotated. The roster lists your old key, and the other members pinned it,
 * so a list signed with the new one would be refused everywhere. Rotate refuses while you
 * share a group; leave it, or hand it over if you own it, and the admin invites you back.
 */
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import * as Cfg from "./config.ts";
import { newKeys } from "./signing.ts";

/** What an invite carries when it replaces a key: the old Nostr key, and the old ed25519
 *  key's signature over the new pair. */
export type Replaces = { np: string; s: string };

const signed = (newNp: string, newPk: string) => Buffer.from(JSON.stringify(["spoochie-rotate", 1, newNp, newPk]));

export function replaceSig(oldPriv: string, newNp: string, newPk: string): string {
  const key = createPrivateKey({ key: Buffer.from(oldPriv, "base64"), type: "pkcs8", format: "der" });
  return sign(null, signed(newNp, newPk), key).toString("base64");
}

export function checkReplace(oldPk: string, newNp: string, newPk: string, s: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(oldPk, "base64"), type: "spki", format: "der" });
    return verify(null, signed(newNp, newPk), key, Buffer.from(s, "base64"));
  } catch { return false; }
}

/** Why rotating now would break something, one line each. Empty: it can go ahead. */
export function blockers(c: Cfg.Config, open: { id: string; subject?: string }[]): string[] {
  const out: string[] = [];
  if (!c.keys?.priv || !c.nostr?.sk || !c.nostr?.pk) out.push("there are no keys to rotate yet");
  if (c.keys?.priv === "@keychain" || c.nostr?.sk === "@keychain") out.push("the keychain did not give the current keys; unlock it and try again");
  for (const t of open) out.push(`spoochie ${t.id}${t.subject ? ` ("${t.subject}")` : ""} is open: close it first, it travels with the old key`);
  for (const g of Object.values(c.groups ?? {})) {
    if (g.members.length > 1) out.push(`you are in group ${g.name} with others: they pinned your old key. Leave it (spoochie group leave ${g.id}), or hand it over first if you own it, and ask an admin to invite you back`);
  }
  for (const [id, p] of Object.entries(c.pendingGroups ?? {})) out.push(`group ${p.name} (${id}) is still waiting for its list, made out to your old key: run this once it arrives and you have left it, or ask for a new invite after rotating`);
  return out;
}

export type Rotated = {
  old: { np: string; pk: string };
  /** The contacts that get an invite: every one with a Nostr key. */
  to: { id: string; name: string }[];
  /** Contacts without a Nostr key: no invite can reach them as a replacement. */
  skipped: string[];
  /** Invites made with the old key and not used yet: they point at a key nobody listens to. */
  dropped: number;
  replaces: Replaces;
};

/** Swaps both keys in `c` and returns what the invites need. Call `blockers` first. */
export function rotate(c: Cfg.Config, nostrKeys: () => { sk: string; pk: string }): Rotated {
  const old = { np: c.nostr!.pk!, pk: c.keys!.pub, priv: c.keys!.priv };
  const signing = newKeys();
  const nk = nostrKeys();
  c.keys = signing;
  c.nostr = { ...c.nostr, sk: nk.sk, pk: nk.pk };
  const dropped = Object.keys(c.invites ?? {}).length;
  c.invites = {};
  const contacts = Object.values(c.contacts ?? {});
  return {
    old: { np: old.np, pk: old.pk },
    to: contacts.filter(x => x.npub).map(x => ({ id: x.id, name: x.name })),
    skipped: contacts.filter(x => !x.npub).map(x => x.name),
    dropped,
    replaces: { np: old.np, s: replaceSig(old.priv, nk.pk, signing.pub) },
  };
}

/**
 * The joiner's side: an invite that says it replaces a key. Null when there is nothing to
 * replace or the replacement checks out; otherwise why the join must stop.
 */
export function replaceProblem(c: Cfg.Config, inv: { x?: Replaces; i?: { np?: string; pk?: string; name?: string } }): string | null {
  if (!inv.x) return null;
  const was = Cfg.contactByNpub(c, inv.x.np);
  // Nobody here had that key: a plain new contact, nothing taken over.
  if (!was) return null;
  if (!was.pk || !inv.i?.np || !inv.i.pk) return `this invite says it replaces ${was.name}'s key, but there is no signing key to check it against. Ask ${was.name} by another channel.`;
  if (!checkReplace(was.pk, inv.i.np, inv.i.pk, inv.x.s)) return `this invite says it replaces ${was.name}'s key, but ${was.name}'s old key did not sign it. Do not use it; ask ${was.name} by another channel.`;
  return null;
}
