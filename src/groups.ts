/**
 * Groups: how people who never invited each other come to be contacts.
 *
 * Until 0.10 contacts were pairwise, so a newcomer knew only whoever invited them. Edu
 * invited everyone, and everyone could talk to Edu and nobody else.
 *
 * A group is a list of members signed by an admin. Every machine keeps the last list it
 * accepted, and accepts a new one only from an admin of the list it already holds (or,
 * the first time, from the admin its invite named), with a higher version, signed with
 * the ed25519 key already pinned for that admin. There is no server: the list travels
 * sealed over Nostr like any envelope, and the signature is what makes it the admin's.
 *
 * Being in a group makes someone a contact. Nothing more: every spoochie still needs the
 * receiver's yes, and `auto <repo>` is still per person and per repo (trust.ts).
 *
 * Admins are not all equal. With every admin able to remove any other, one stolen admin
 * key took the whole group: it removed the creator and the other admins, and won any
 * same-version tie it wanted by signing until its signature sorted larger. So the group
 * has an owner, its creator, and `breaks` holds what no other admin may do to it.
 */
import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import * as Cfg from "./config.ts";

export type Member = { np: string; pk: string; name: string; r?: string[] };
export type Roster = {
  id: string; name: string; v: number;
  /** Nostr hex pk of the one admin who alone may remove or demote admins, and hand this role on. */
  owner: string;
  admins: string[]; members: Member[];
  by: string; sig: string;
};

/** A roster travels as one Nostr event. Measured: 200 members with 3 relays each wrap to
 *  131,585 bytes, over nos.lol's 128 KB limit, and 8 relays each hit it at 120. At 100
 *  with 8 relays each it stays under. */
export const MAX_MEMBERS = 100;
const HEX = /^[0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9+/=]{20,200}$/;

const cleanName = (s: unknown) => typeof s === "string"
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point; a name ends up in a prompt.
  ? s.replace(/[\u0000-\u001f\u007f\u2028\u2029[\]`@]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60)
  : "";

/** A group's name is typed after `group`, so it is kept to what a shell takes without quotes. */
export const groupKey = (n: string) => n.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40);

function signedBytes(r: Omit<Roster, "sig">): Buffer {
  const members = [...r.members].sort((a, b) => a.np.localeCompare(b.np)).map(m => [m.np, m.pk, m.name, m.r ?? []]);
  // 2 since the owner went in: a v1 signature covered no owner, so one could not be told
  // from a list where someone else wrote their own name in that field.
  return Buffer.from(JSON.stringify(["spoochie-group", 2, r.id, r.name, r.v, r.owner, [...r.admins].sort(), members, r.by]));
}

export function signRoster(r: Omit<Roster, "sig">, priv: string): Roster {
  const norm = { ...r, admins: [...r.admins].sort(), members: [...r.members].sort((a, b) => a.np.localeCompare(b.np)) };
  const key = createPrivateKey({ key: Buffer.from(priv, "base64"), type: "pkcs8", format: "der" });
  return { ...norm, sig: sign(null, signedBytes(norm), key).toString("base64") };
}

export function checkRoster(r: Roster, pub: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(pub, "base64"), type: "spki", format: "der" });
    return verify(null, signedBytes(r), key, Buffer.from(r.sig, "base64"));
  } catch { return false; }
}

/**
 * How far a version may go. Every change adds one, so a roster that jumps further was
 * signed to win, not to change something. Found in the review of 2026-12-01: an admin
 * could sign v = 1.79e308, and the owner's next change computed v + 1 = v, so the owner
 * could no longer remove that admin by version, only by luck of the signature tie-break.
 */
const MAX_VERSION = 2 ** 31 - 1;
const MAX_JUMP = 1000;

/** The shape, before anything is believed. A roster is someone else's text until it verifies. */
export function parseRoster(text: string): Roster | null {
  let j: any;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== "object") return null;
  if (typeof j.id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(j.id)) return null;
  if (!Number.isInteger(j.v) || j.v < 1 || j.v > MAX_VERSION) return null;
  if (!Array.isArray(j.admins) || !j.admins.length || !j.admins.every((a: unknown) => typeof a === "string" && HEX.test(a))) return null;
  if (!Array.isArray(j.members) || j.members.length > MAX_MEMBERS) return null;
  if (typeof j.by !== "string" || !HEX.test(j.by) || typeof j.sig !== "string") return null;
  if (typeof j.owner !== "string" || !HEX.test(j.owner) || !j.admins.includes(j.owner)) return null;
  const members: Member[] = [];
  for (const m of j.members) {
    if (!m || !HEX.test(m.np) || typeof m.pk !== "string" || !B64.test(m.pk)) return null;
    const name = cleanName(m.name);
    if (!name || name !== m.name) return null;
    const r = Array.isArray(m.r) ? m.r : [];
    if (r.length > 8 || !r.every((u: unknown) => typeof u === "string" && /^wss:\/\/[^\s]{1,200}$/.test(u))) return null;
    members.push({ np: m.np, pk: m.pk, name, ...(r.length ? { r } : {}) });
  }
  const name = groupKey(typeof j.name === "string" ? j.name : "");
  if (!name || name !== j.name) return null;
  // Admins are members; a list where they are not was not made by this code.
  if (!j.admins.every((a: string) => members.some(m => m.np === a))) return null;
  return { id: j.id, name, v: j.v, owner: j.owner, admins: j.admins, members, by: j.by, sig: j.sig };
}

 /**
 * What a new list may not do to the one before it, checked by the admin who makes it
 * (`change`) and by every machine that receives it (`judge`), so a modified client
 * gains nothing by skipping the local check. Null when the list is fine.
 *
 * - The owner is always a member and an admin.
 * - The owner changes only in a list the owner signed, and only to someone already admin.
 * - Only the owner takes someone off the admin list, or out of the group while admin. An
 *   admin may still drop themselves: that takes power from nobody else.
 *
 * Checked against the list the machine holds, which may be older than the one the new
 * list was made from. A machine that missed a version where the owner removed an admin
 * refuses the next list another admin signs, and catches up with the next one the owner
 * signs. The admin check in `judge` already behaved that way; refusing is the safe side.
 */
export function breaks(before: Roster | undefined, after: Pick<Roster, "owner" | "admins" | "members" | "by">): string | null {
  const ownerName = before?.members.find(m => m.np === before.owner)?.name ?? "its owner";
  // The hand-over first, so that naming a non-admin owner says why, not just that it broke.
  if (before && after.owner !== before.owner) {
    if (after.by !== before.owner) return `only ${ownerName}, the owner of ${before.name}, can hand it to someone else`;
    if (!before.admins.includes(after.owner)) return "a group can only be handed to someone who is already an admin";
  }
  if (!after.admins.includes(after.owner) || !after.members.some(m => m.np === after.owner)) {
    return before && after.by !== after.owner
      ? `${ownerName} owns ${before.name}, and the owner stays a member and an admin`
      : "the owner stays a member and an admin; to step away, hand the group to another admin first";
  }
  if (before && after.by !== before.owner && before.admins.some(a => a !== after.by && !after.admins.includes(a))) {
    return `only ${ownerName}, the owner of ${before.name}, can remove an admin or take their admin away`;
  }
  return null;
}

export type Verdict = { ok: true; roster: Roster; removed: boolean } | { ok: false; reason: string };

/**
 * Whether to accept a roster that arrived sealed by Nostr key `from`. Does not write.
 * The rules, in order, are the spec's (docs/superpowers/specs/2026-10-10-groups-and-invites-design.md).
 */
export function judge(c: Cfg.Config, r: Roster, from: string, me: string): Verdict {
  if (r.by !== from) return { ok: false, reason: "the seal and the signature name different people" };
  const current = Cfg.own(c.groups, r.id);
  const pending = Cfg.own(c.pendingGroups, r.id);
  if (current) {
    if (!current.admins.includes(from)) return { ok: false, reason: `not an admin of ${current.name}` };
  } else if (pending?.admin !== from) {
    return { ok: false, reason: "a group I was not invited to, or not by this admin" };
  }
  const pinned = (Cfg.contactByNpub(c, from) as { pk?: string } | null)?.pk;
  if (!pinned) return { ok: false, reason: "no signing key pinned for that admin" };
  if (!r.members.some(m => m.np === from && m.pk === pinned)) return { ok: false, reason: "the admin's key in the list is not the one I pinned" };
  if (!checkRoster(r, pinned)) return { ok: false, reason: "the signature does not check out" };
  // Before the version and the tie: a list that wins the tie by its signature must still
  // be one its signer was allowed to make against what I hold.
  const broken = breaks(current, r);
  if (broken) return { ok: false, reason: broken };
  if (current) {
    if (r.v < current.v) return { ok: false, reason: `older version (${r.v} < ${current.v})` };
    if (r.v > current.v + MAX_JUMP) return { ok: false, reason: `a jump from version ${current.v} to ${r.v}, more than ${MAX_JUMP} at once` };
    // Two admins editing at once produce two lists with the same number. Both machines
    // must end on the same one, so the larger signature wins everywhere.
    if (r.v === current.v && r.sig <= current.sig) return { ok: false, reason: "already have this version" };
  }
  return { ok: true, roster: r, removed: !r.members.some(m => m.np === me) };
}

/**
 * Makes the contacts match the groups. Members become contacts; someone who left every
 * group I share with them stops being one, unless I met them directly.
 */
export function syncContacts(c: Cfg.Config, before: Roster | undefined, after: Roster | null, me: string): { added: string[]; removed: string[]; conflicts: string[] } {
  const gid = (after ?? before)!.id;
  const out = { added: [] as string[], removed: [] as string[], conflicts: [] as string[] };
  const keep = new Set<string>();
  for (const m of after?.members ?? []) {
    if (m.np === me) continue;
    keep.add(m.np);
    const prev = Cfg.contactByNpub(c, m.np) as (NonNullable<Cfg.Config["contacts"]>[string]) | null;
    if (prev?.pk && prev.pk !== m.pk) { out.conflicts.push(prev.name); continue; }
    if (!prev) {
      Cfg.addContact(c, { id: `nostr:${m.np}`, name: m.name, pk: m.pk, npub: m.np, relays: m.r });
      out.added.push(m.name);
    } else {
      Cfg.addContact(c, { id: prev.id, name: prev.name, pk: m.pk, npub: m.np, relays: m.r?.length ? m.r : prev.relays });
    }
    const x = Cfg.contactByNpub(c, m.np) as NonNullable<Cfg.Config["contacts"]>[string];
    // A contact that existed before any group knew it was met directly: a removal must
    // not take it away.
    if (prev && !prev.groups && prev.direct === undefined) x.direct = true;
    x.groups = [...new Set([...(x.groups ?? []), gid])];
  }
  for (const m of before?.members ?? []) {
    if (m.np === me || keep.has(m.np)) continue;
    const x = Cfg.contactByNpub(c, m.np) as NonNullable<Cfg.Config["contacts"]>[string] | null;
    if (!x) continue;
    x.groups = (x.groups ?? []).filter(g => g !== gid);
    if (!x.groups.length && !x.direct) {
      for (const [k, v] of Object.entries(c.contacts ?? {})) if (v === x) delete c.contacts![k];
      out.removed.push(x.name);
    }
  }
  return out;
}

/** Accepts a roster: judge, then store and sync. Returns what changed, or why not. */
export function accept(c: Cfg.Config, r: Roster, from: string, me: string): Verdict & { changes?: ReturnType<typeof syncContacts> } {
  const v = judge(c, r, from, me);
  if (!v.ok) return v;
  const before = Cfg.own(c.groups, r.id);
  delete c.pendingGroups?.[r.id];
  if (v.removed) {
    const changes = syncContacts(c, before, null, me);
    delete c.groups?.[r.id];
    return { ...v, changes };
  }
  const changes = syncContacts(c, before, r, me);
  c.groups = { ...(c.groups ?? {}), [r.id]: r };
  return { ...v, changes };
}

/**
 * The group a person means by a name, or by its id. Two groups can share a name: each
 * admin names their own, and a roster from someone else's "team" is accepted like any
 * other. Then the name alone picks none (null, and `sameName` says which ones), so
 * `leave` or `invite --group` never act on the wrong one. Up to 0.12.1 it took the first.
 */
export function byName(c: Cfg.Config, name: string): Roster | null {
  if (Object.hasOwn(c.groups ?? {}, name)) return c.groups![name];
  const k = groupKey(name);
  const all = Object.values(c.groups ?? {}).filter(g => g.name === k);
  return all.length === 1 ? all[0] : null;
}

/** The ids of the groups called this, when it is more than one. */
export function sameName(c: Cfg.Config, name: string): string[] {
  const all = Object.values(c.groups ?? {}).filter(g => g.name === groupKey(name));
  return all.length > 1 ? all.map(g => g.id) : [];
}

type Me = { np: string; pk: string; priv: string; name: string; r?: string[] };

export function create(c: Cfg.Config, name: string, me: Me): { ok: true; roster: Roster } | { ok: false; error: string } {
  const k = groupKey(name);
  if (!k) return { ok: false, error: "a group name is letters, digits, - and _" };
  if (byName(c, k)) return { ok: false, error: `you are already in a group called ${k}` };
  const roster = signRoster({ id: randomBytes(16).toString("base64url"), name: k, v: 1, owner: me.np, admins: [me.np], members: [self(me)], by: me.np }, me.priv);
  c.groups = { ...(c.groups ?? {}), [roster.id]: roster };
  return { ok: true, roster };
}

/** The relays a member entry may carry: what parseRoster accepts, so one entry cannot make
 *  the whole list unreadable. A member's relays come from their own config or their hello
 *  (`spoochie nostr --relays` takes any number, and ws://), and the list is signed as it is. */
export const rosterRelays = (r: unknown): string[] =>
  (Array.isArray(r) ? r : []).filter((u): u is string => typeof u === "string" && /^wss:\/\/[^\s]{1,200}$/.test(u)).slice(0, 8);
const withRelays = (r: unknown) => { const ok = rosterRelays(r); return ok.length ? { r: ok } : {}; };

const self = (me: Me): Member => ({ np: me.np, pk: me.pk, name: cleanName(me.name) || "someone", ...withRelays(me.r) });

/**
 * An admin's change: returns the next version, signed, and stores it. The caller sends it
 * to every member of the new list and of the old one (a removed member learns it too).
 */
export function change(c: Cfg.Config, gid: string, me: Me, edit: (g: { owner: string; admins: string[]; members: Member[] }) => string | null): { ok: true; roster: Roster; before: Roster } | { ok: false; error: string } {
  const before = Cfg.own(c.groups, gid);
  if (!before) return { ok: false, error: "you are not in that group" };
  if (!before.admins.includes(me.np)) return { ok: false, error: `only an admin of ${before.name} can change it` };
  const draft = { owner: before.owner, admins: [...before.admins], members: before.members.map(m => m.np === me.np ? self(me) : { ...m }) };
  const err = edit(draft);
  if (err) return { ok: false, error: err };
  if (!draft.admins.length) return { ok: false, error: "a group needs at least one admin" };
  if (draft.members.length > MAX_MEMBERS) return { ok: false, error: `a group holds at most ${MAX_MEMBERS} people` };
  draft.admins = draft.admins.filter(a => draft.members.some(m => m.np === a));
  if (!draft.admins.length) return { ok: false, error: "a group needs at least one admin" };
  const broken = breaks(before, { ...draft, by: me.np });
  if (broken) return { ok: false, error: broken };
  const roster = signRoster({ id: gid, name: before.name, v: before.v + 1, owner: draft.owner, admins: draft.admins, members: draft.members, by: me.np }, me.priv);
  syncContacts(c, before, roster, me.np);
  c.groups![gid] = roster;
  return { ok: true, roster, before };
}

export const addMember = (m: Member) => (g: { members: Member[] }) => {
  const { r: _r, ...rest } = m;
  g.members = [...g.members.filter(x => x.np !== m.np), { ...rest, name: cleanName(m.name) || "someone", ...withRelays(m.r) }];
  return null;
};

export const removeMember = (np: string) => (g: { admins: string[]; members: Member[] }) => {
  if (!g.members.some(m => m.np === np)) return "that person is not in the group";
  g.members = g.members.filter(m => m.np !== np);
  g.admins = g.admins.filter(a => a !== np);
  return null;
};

export const setAdmin = (np: string, on: boolean) => (g: { admins: string[]; members: Member[] }) => {
  if (!g.members.some(m => m.np === np)) return "that person is not in the group";
  g.admins = on ? [...new Set([...g.admins, np])] : g.admins.filter(a => a !== np);
  return null;
};

/** Hands the group to `np`, who must already be an admin. `breaks` refuses it unless the
 *  owner signs, so any admin may call this and only the owner gets a list out of it. The
 *  old owner stays an admin, now one the new owner can demote. */
export const setOwner = (np: string) => (g: { owner: string; admins: string[]; members: Member[] }) => {
  if (!g.members.some(m => m.np === np)) return "that person is not in the group";
  if (g.owner === np) return "they already own it";
  g.owner = np;
  return null;
};

/** Leaving is local: the group and the contacts it brought go. The admins learn it when
 *  they remove you, or not at all; a list I no longer hold cannot be pushed back on me
 *  without a fresh invite, because only `pendingGroups` or a held list let one in. */
export function leave(c: Cfg.Config, gid: string, me: string): string[] {
  const before = Cfg.own(c.groups, gid);
  if (!before) return [];
  const { removed } = syncContacts(c, before, null, me);
  delete c.groups![gid];
  return removed;
}

/** Everyone a roster must reach: the members of the new list and of the old one, but me. */
export function recipients(after: Roster, before: Roster | undefined, me: string): Member[] {
  const all = new Map<string, Member>();
  for (const m of [...(before?.members ?? []), ...after.members]) if (m.np !== me) all.set(m.np, m);
  return [...all.values()];
}
