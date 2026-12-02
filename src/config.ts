import { readFileSync, existsSync, renameSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT, ensureDirs, writeAtomic } from "./paths.ts";
import * as L from "./keychain.ts";
import { renameKey, renameKeys, renameValue, eachEntry } from "./migrate.ts";
import { policy } from "./policy.ts";

export type Config = {
  /** The name others see you by. Defaults to your system user. */
  human?: string;
  /** The topic guardian costs one Haiku call per message. */
  guardian: boolean;
  /** The guardian's program instead of `claude -p`, for a machine without Claude Code:
   *  argv, the prompt on stdin, one line of JSON out (guardian.ts). */
  guardianCommand?: string[];
  /** Publish the transcript as an Artifact on open and on every turn. */
  transcript: boolean;
  /** Incoming spoochies are handled by a separate Claude (claude -p in the repo), not the
   *  session you work in. That one only gets the notice. Off, everything goes into your session. */
  aside?: boolean;
  /** The aside Claude works on a clean copy of the repo (git worktree of HEAD), not on
   *  your checkout: even if something slipped through the tool list, your files are not
   *  touched. Catch: anything uncommitted (.env, local changes) is not in the copy. Off,
   *  it works in the real checkout. */
  asideCopy?: boolean;
  /** Closing a spoochie deletes the conversation: locally (id, subject, who and when
   *  remain), and a deletion request goes to the relays for what was sent. On by default. */
  eraseOnClose?: boolean;
  /** Who invited you, whom you have invited, and the members of your groups. "@edu"
   *  resolves here. */
  contacts?: Record<string, {
    id: string; name: string; pk?: string; npub?: string; relays?: string[];
    /** Trust level. "high" silences the "off topic" labels, which are noise when you
     *  already know who you are talking to. It never opens the hold on messages that ask
     *  to act: see trust.ts. */
    level?: "high" | "normal";
    /** Standing, scoped consent: names of repos whose spoochies from this person get in
     *  without showing the dialog. Per person AND per repo, never global. */
    auto?: string[];
    /** When their last envelope arrived. It is the closest to "they are there" you can
     *  say without inventing a probe: it does not say whether they are there now, it says
     *  when they were. */
    lastSeen?: number;
    /** Made by a direct invite or join (and every contact from before 0.10). A group
     *  removal never deletes a contact that has this. */
    direct?: boolean;
    /** Ids of the groups this contact came through. See groups.ts. */
    groups?: string[];
  }>;
  /** Groups I am in, by id: the last roster I accepted, as signed by an admin (groups.ts). */
  groups?: Record<string, import("./groups.ts").Roster>;
  /** The group named by the invite I joined with, until its first roster arrives. Only
   *  that admin can send me the first one. */
  pendingGroups?: Record<string, { name: string; admin: string; at: number }>;
  /** Unredeemed invites, by nonce: who was invited and when. A hello over Nostr only gets
   *  in with one of these (keys.ts). They expire after 30 days. */
  invites?: Record<string, { id?: string; name?: string; at: number; group?: string;
    /** The 6-digit code told by another channel, and the wrong tries so far (keys.ts). */
    code?: string; tries?: number }>;
  /** This person's Nostr keys (secp256k1, hex) and relays. Born at join. */
  nostr?: { sk?: string; pk?: string; relays?: string[] };
  /** The ed25519 key group rosters are signed with. Born at join. */
  keys?: { pub: string; priv: string };
};

/**
 * The config as `spoochie config` prints it: no private key, no Nostr secret, no invite
 * nonce or code. The command runs inside Claude Code, so what it prints lands in the
 * session's transcript and goes to the model; up to 0.12.1 that included both keys,
 * read back from the keychain when they lived there.
 */
export function forDisplay(c: Config): Record<string, unknown> {
  const hidden = (v: unknown) => v ? (v === L.MARKER ? "(in the keychain)" : "(hidden)") : undefined;
  return {
    ...c,
    keys: c.keys ? { pub: c.keys.pub, priv: hidden(c.keys.priv) } : undefined,
    nostr: c.nostr ? { ...c.nostr, sk: hidden(c.nostr.sk) } : undefined,
    invites: c.invites ? Object.values(c.invites).map(i => ({ name: i.name ?? i.id, group: i.group, at: new Date(i.at).toISOString().slice(0, 16) })) : undefined,
  };
}

const FILE = join(ROOT, "config.json");
/** Top-level keys of a 0.11 config that 0.12 no longer reads. */
const RETIRED_KEYS = ["slack", "notices", "transport", "transporte", "avisos"];
const DEFAULTS: Config = { guardian: true, transcript: false, aside: true };

/**
 * A config.json written by 0.10 or earlier, with its keys in English. Up to 0.10 the
 * keys were Spanish; they move to their new names here, and `save` writes only those.
 * Works on the parsed JSON in place and returns it.
 */
export function fromOlderConfig(j: any): any {
  if (!j || typeof j !== "object") return j;
  renameKeys(j, {
    aparte: "aside", aparteCopia: "asideCopy", borrarAlCerrar: "eraseOnClose", avisos: "notices",
    invitaciones: "invites", grupos: "groups", grupoPendiente: "pendingGroups", transporte: "transport",
  });
  eachEntry(j.invites, inv => renameKey(inv, "grupo", "group"));
  // The keychain marker was "@llavero".
  for (const [o, k] of [[j.keys, "priv"], [j.nostr, "sk"]] as const) {
    renameValue(o, k, { [L.OLD_MARKER]: L.MARKER });
  }
  eachEntry(j.contacts, x => {
    renameKey(x, "nivel", "level", { alto: "high" });
    renameKeys(x, { visto: "lastSeen", directo: "direct", grupos: "groups" });
  });
  // 0.12 travels only over Nostr. What 0.11 and earlier kept for the other transport
  // (its tokens, its notices, the transport choice) is dropped on load, and the next
  // save writes the file without it. The keychain copies go in `dropRetiredSecrets`.
  for (const k of RETIRED_KEYS) delete j[k];
  return j;
}

const BACKUP = `${FILE}.bak`;

/**
 * Whether the file exists but could not be read. While this is true, `save` does not
 * write: in here are your signing key, your Nostr key and your whole
 * contacts list, and saving over something we do not understand loses them for good.
 */
let broken = false;
export const unreadableConfig = () => broken;

function readFrom(path: string): Config | null {
  try {
    const text = readFileSync(path, "utf8");
    if (!text.trim()) return null;
    const j = fromOlderConfig(JSON.parse(text));
    return j && typeof j === "object" ? { ...DEFAULTS, ...j } : null;
  } catch { return null; }
}

/**
 * Reads the config. And if it cannot, it says so instead of inventing an empty one.
 *
 * `save` used to truncate and write, so a process killed halfway (a SIGKILL, a power cut,
 * the OOM killer) left the file half written. Probe: with the file cut in half, `load`
 * returned the default config without a word (signing key: none, contacts: empty) and
 * the next `save` wrote over it. So the three keys and every contact were lost, silently
 * and for good. No attacker needed: restarting at the wrong moment is enough.
 *
 * Now `save` writes to the side and renames (rename is atomic on the same disk: either
 * the whole old file is there or the whole new one), keeps a copy of the previous one,
 * and this reads the copy if the good one does not parse.
 */
/** What this process last read, exactly as it was on disk. Tells "I deleted this" apart
 *  from "I never saw this". See `save`. */
let lastRead: string | null = null;

export function load(): Config {
  ensureDirs();
  if (!existsSync(FILE)) { broken = false; lastRead = null; return { ...DEFAULTS }; }
  const c = readFrom(FILE);
  if (c) { broken = false; try { lastRead = readFileSync(FILE, "utf8"); } catch { lastRead = null; } return fillFromKeychain(c); }
  const backup = readFrom(BACKUP);
  if (backup) {
    broken = false;
    console.error(`spoochie: ${FILE} does not parse; carrying on with the backup (${BACKUP}). Look at both before touching anything.`);
    return fillFromKeychain(backup);
  }
  broken = true;
  console.error(`spoochie: ${FILE} does not parse and there is no usable backup. I will NOT write over it: it holds your signing key, your Nostr key and your contacts. Put it aside and look at what is inside.`);
  return { ...DEFAULTS };
}

/**
 * The config as it applies right now: the person's own, with the organization's policy
 * (policy.ts) on top. For reading a setting only. Never pass the result to `save`: the
 * policy would end up written into the person's file and outlive its removal.
 */
export function settings(): Config {
  const c = load();
  const p = policy();
  return {
    ...c,
    ...(p.guardian !== undefined ? { guardian: p.guardian } : {}),
    ...(p.aside !== undefined ? { aside: p.aside } : {}),
    ...(p.transcript !== undefined ? { transcript: p.transcript } : {}),
    ...(p.guardianCommand !== undefined ? { guardianCommand: p.guardianCommand } : {}),
  };
}

/**
 * Swaps the `@keychain` markers for the real secret. If the keychain does not answer, the
 * marker stays: better for spoochie to say "I have no key" than to sign with the string
 * "@keychain" and have the other side drop the envelopes without knowing why.
 */
export function fillFromKeychain(c: Config): Config {
  const needs = c.keys?.priv === L.MARKER || c.nostr?.sk === L.MARKER;
  if (!needs) return c;
  if (c.keys?.priv === L.MARKER) { const v = L.read(L.ACCOUNTS.signing); if (v) c.keys = { ...c.keys, priv: v }; }
  if (c.nostr?.sk === L.MARKER) { const v = L.read(L.ACCOUNTS.nostr); if (v) c.nostr = { ...c.nostr, sk: v }; }
  return c;
}

/** Moves the two secrets to the keychain and leaves the marker in the file. Returns which ones. */
export function toKeychain(c: Config): string[] {
  const moved: string[] = [];
  if (c.keys?.priv && c.keys.priv !== L.MARKER && L.store(L.ACCOUNTS.signing, c.keys.priv)) { c.keys.priv = L.MARKER; moved.push("signing key"); }
  if (c.nostr?.sk && c.nostr.sk !== L.MARKER && L.store(L.ACCOUNTS.nostr, c.nostr.sk)) { c.nostr.sk = L.MARKER; moved.push("Nostr key"); }
  return moved;
}

/** Takes them out of the keychain and puts them back in the file. So it can be undone. */
export function fromKeychain(c: Config): string[] {
  const restored: string[] = [];
  const pairs: [keyof typeof L.ACCOUNTS, (v: string) => void][] = [
    ["signing", v => { c.keys = { ...c.keys!, priv: v }; }],
    ["nostr", v => { c.nostr = { ...c.nostr, sk: v }; }],
  ];
  for (const [account, put] of pairs) {
    const v = L.read(L.ACCOUNTS[account]);
    if (v) { put(v); L.remove(L.ACCOUNTS[account]); restored.push(account); }
  }
  // The next save writes them in the clear on purpose: see mask.
  if (restored.length) leavingKeychain = true;
  return restored;
}

/** Contacts are stored under their name lowercased and without spaces, which is how it
 *  is typed after the @. */
export function contactByNpub(c: Config, pk: string): { id: string; name: string; pk?: string; npub?: string; relays?: string[] } | null {
  return Object.values(c.contacts ?? {}).find(x => x.npub === pk) ?? null;
}

export function addContact(c: Config, p: { id: string; name: string; pk?: string; npub?: string; relays?: string[] }) {
  // If they were already there under another name (or with a key), keep what was known.
  const prev = contactById(c, p.id);
  if (prev) {
    for (const [k, v] of Object.entries(c.contacts ?? {})) if (v.id === p.id) delete c.contacts![k];
  }
  // The name is set by the envelope's sender and is not signed: a new id calling itself
  // "Edu" cannot take over the real Edu's entry. It gets a suffix.
  let key = contactKey(p.name);
  const taken = own(c.contacts, key);
  if (taken && taken.id !== p.id) key = `${key}-${p.id.slice(-4).toLowerCase()}`;
  c.contacts = { ...(c.contacts ?? {}), [key]: { ...prev, ...p, pk: p.pk ?? prev?.pk, npub: p.npub ?? prev?.npub, relays: p.relays ?? prev?.relays } };
}

/** One entry of the contact list, with everything spoochie knows about that person. */
export type Contact = NonNullable<Config["contacts"]>[string];

export function contactById(c: Config, id: string): Contact | null {
  return Object.values(c.contacts ?? {}).find(x => x.id === id) ?? null;
}

/** `map[key]` only if `key` is the map's own entry. The maps in config.json are keyed by
 *  text that comes off the wire (an invite nonce, a group id, a sender's name), and a plain
 *  lookup of "constructor" or "__proto__" returns Object's, which counts as found. */
export function own<T>(map: Record<string, T> | undefined, key: string | undefined): T | undefined {
  return map && key !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

export const contactKey = (n: string) => n.toLowerCase().replace(/\s+/g, "");

export function contact(c: Config, needle: string): Contact | null {
  return own(c.contacts, contactKey(needle)) ?? null;
}

const LOCK = `${FILE}.lock`;
const LOCK_STALE_MS = 5000;

/** A file lock, short and with an expiry. If someone dies holding it, after 5 s it stops
 *  counting: a lock held forever would be worse than the race it prevents. */
function withLock<T>(fn: () => T): T {
  for (let i = 0; i < 100; i++) {
    try {
      closeSync(openSync(LOCK, "wx"));
      try { return fn(); } finally { try { unlinkSync(LOCK); } catch {} }
    } catch {
      try { if (Date.now() - statSync(LOCK).mtimeMs > LOCK_STALE_MS) unlinkSync(LOCK); } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  // No lock after two seconds: write anyway. Losing an update is bad; not saving the key
  // you just created is worse.
  return fn();
}

/**
 * Saves the config.
 *
 * Two processes do this at the same time all the time: the daemon records a contact on
 * every incoming message (`touchContact`) and pins keys, and the CLI writes in `join`,
 * `contacts`, `trust`, `rotate` and `forget`. Both do read-modify-save on the whole
 * file, so the last one to save erased whatever the other had done. Probe: A reads, B
 * reads, A adds Ana, B adds Bea, and at the end only Bea is there. So a freshly pinned
 * key, or your own keys just created by `join`, disappear without a word.
 *
 * Fixed in two steps. The lock keeps two writes from stepping on each other. And before
 * writing it checks whether the file changed since THIS process read it: whatever
 * appeared meanwhile in the contacts or the invites is kept. Comparing with what was
 * read, and not just with what is there, is what tells "I deleted this" apart from "I
 * never saw this": a `spoochie forget` still forgets.
 */
export function save(c: Config) {
  ensureDirs();
  // With an unreadable config nothing is written: it would turn "cannot read it" into "it does not exist".
  if (broken) { console.error("spoochie: not saving anything while config.json does not parse"); return; }
  withLock(() => {
    const onDisk = existsSync(FILE) ? readFileSync(FILE, "utf8") : null;
    if (onDisk !== null && onDisk !== lastRead) keepOthersChanges(c, onDisk);
    const text = JSON.stringify(mask(c, onDisk), null, 2);
    leavingKeychain = false;
    // The backup of the previous one first, then the new one in one piece (`writeAtomic`).
    // The three keys and the contacts are in here: if something goes wrong, we want to be
    // able to go back, not just avoid ending up half written.
    try { if (existsSync(FILE)) renameSync(FILE, BACKUP); } catch {}
    writeAtomic(FILE, text);
    lastRead = text;
  });
}

/** What another process added while this one had its copy in hand. Only what was not
 *  there when we read: what was there and is gone now, we deleted it ourselves. */
function keepOthersChanges(c: Config, onDiskText: string) {
  let disk: any, read: any;
  // Either copy may still have 0.10's key names: an older process can have saved it.
  try { disk = fromOlderConfig(JSON.parse(onDiskText)); } catch { return; }
  try { read = lastRead ? fromOlderConfig(JSON.parse(lastRead)) : {}; } catch { read = {}; }
  // A group another process accepted meanwhile: the higher version wins, whoever saved it.
  for (const [k, g] of Object.entries(disk?.groups ?? {}) as [string, { v?: number }][]) {
    const mine = (c.groups ??= {})[k];
    if (k in (read?.groups ?? {}) && !mine) continue;
    if (!mine || (g?.v ?? 0) > (mine.v ?? 0)) c.groups[k] = g as any;
  }
  // Invites: the daemon counts wrong codes and deletes the invite at the third. A CLI
  // that read before that and saves after would put the invite back with the old count,
  // and a guesser would get three more tries each time the person ran a command.
  const invDisk = disk?.invites ?? {}, invRead = read?.invites ?? {};
  for (const k of Object.keys(c.invites ?? {})) {
    const mine = c.invites![k];
    if (k in invRead && !(k in invDisk) && JSON.stringify(mine) === JSON.stringify(invRead[k])) { delete c.invites![k]; continue; }
    const tries = Math.max(mine.tries ?? 0, invDisk[k]?.tries ?? 0);
    if (tries) mine.tries = tries;
  }
  for (const map of ["contacts", "invites", "pendingGroups"] as const) {
    const theirs = disk?.[map], seen = read?.[map] ?? {};
    if (!theirs || typeof theirs !== "object") continue;
    for (const k of Object.keys(theirs)) {
      if (k in seen) continue;                       // it was there: if it is missing, we removed it
      const mine = (c as any)[map] ?? ((c as any)[map] = {});
      if (!(k in mine)) mine[k] = theirs[k];
    }
  }
}

/** For tests: forget that the config was broken. */
export function forgetBroken() { broken = false; }

/**
 * Puts the marker back on the secrets that live in the keychain.
 *
 * Without this, the migration undid itself silently: `load` filled in the real secret,
 * any later `save` (and there is one in almost every operation) wrote it in the clear
 * again, and the keychain was just decoration. It is decided by asking the keychain, not
 * by remembering a state: if there is a key for that account there, the file gets the marker.
 */
export function mask(c: Config, onDisk: string | null = null): Config {
  if (!L.available()) return c;
  const copy: Config = JSON.parse(JSON.stringify(c));
  // A secret the file already keeps in the keychain stays there, even if the keychain does
  // not answer right now (locked mid-session): up to 0.12.1 a failed read here wrote the
  // key in the clear. Only `spoochie keychain off` takes it out, and says so.
  let disk: any = null;
  try { disk = onDisk ? fromOlderConfig(JSON.parse(onDisk)) : null; } catch {}
  const kept = (v: unknown) => !leavingKeychain && (v === L.MARKER || v === L.OLD_MARKER);
  if (copy.keys?.priv && (kept(disk?.keys?.priv) || L.read(L.ACCOUNTS.signing))) copy.keys.priv = L.MARKER;
  if (copy.nostr?.sk && (kept(disk?.nostr?.sk) || L.read(L.ACCOUNTS.nostr))) copy.nostr.sk = L.MARKER;
  return copy;
}

/** Set by fromKeychain, for the one save that writes the secrets back into the file. */
let leavingKeychain = false;

/**
 * Records that someone was heard from. Called on receiving an envelope from them, over
 * any transport.
 *
 * It is not live presence: there is no "are you there?" to send, and adding one would
 * mean touching the protocol to answer something the conversation itself already
 * answers. What is stored is a fact we already have: when their last one arrived.
 * `spoochie contacts` shows it, and with that you decide whether to open a tunnel now or
 * reach them some other way.
 */
export function touchContact(sender: { id?: string; npub?: string }, now = Date.now()) {
  const c = load();
  const x = (sender.id ? contactById(c, sender.id) : null) ?? (sender.npub ? contactByNpub(c, sender.npub) : null);
  if (!x) return;
  (x as { lastSeen?: number }).lastSeen = now;
  save(c);
}
