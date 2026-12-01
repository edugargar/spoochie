/**
 * How group rosters move between daemons. groups.ts decides what a roster means; this
 * decides when one is sent and what happens when one arrives.
 *
 * Kept out of daemon.ts because that file starts a daemon on import, and every rule
 * here needs a test that does not.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Cfg from "./config.ts";
import * as G from "./groups.ts";
import { ROOT, ensureDirs } from "./paths.ts";
import { fallbackRelays, myRelays } from "./nostr.ts";
import type { Decision } from "./keys.ts";

type Log = (...a: unknown[]) => void;
/** NostrBridge.sendRoster, or a fake in the tests. */
export type Send = (toPk: string, relays: string[], roster: G.Roster) => Promise<boolean>;

/** Me as groups.ts wants me: both public keys, the private one to sign, name and relays.
 *  Null without a signing key, and then I can sign no roster. */
export function me(c: Cfg.Config): { np: string; pk: string; priv: string; name: string; r: string[] } | null {
  if (!c.nostr?.pk || !c.keys?.pub || !c.keys?.priv) return null;
  return { np: c.nostr.pk, pk: c.keys.pub, priv: c.keys.priv, name: c.human ?? "someone", r: myRelays(c) };
}

/** A roster arrived from Nostr key `from`. Judges it, stores it if it passes, and logs what changed or why not. */
export function receive(text: string, from: string, log: Log): ReturnType<typeof G.accept> | null {
  const r = G.parseRoster(text);
  if (!r) { log("group", "list from", from.slice(0, 12), "does not parse; dropped"); return null; }
  const c = Cfg.load();
  const mine = c.nostr?.pk;
  if (!mine) return null;
  const v = G.accept(c, r, from, mine);
  if (!v.ok) { log("group", r.name, `v${r.v}`, "refused:", v.reason); return v; }
  Cfg.save(c);
  const ch = v.changes;
  log("group", r.name, `v${r.v}`, v.removed ? "I was removed; group deleted" : "accepted",
    `added: ${ch?.added.join(", ") || "-"}`, `removed: ${ch?.removed.join(", ") || "-"}`,
    ...(ch?.conflicts.length ? [`key conflicts, left as they were: ${ch.conflicts.join(", ")}`] : []));
  return v;
}

const SPKI = /^[A-Za-z0-9+/]{40,100}={0,2}$/;

/**
 * Someone I invited into a group said hello. If I am still an admin of that group, they
 * go into its roster with the signing key their hello carried, and the caller sends the
 * new roster to `to`. Writes in `c`; the caller saves.
 *
 * A member's signing key is what the others pin for them, so it is never invented: a
 * hello without one (a joiner older than 0.10) leaves them a direct contact and out of
 * the group, said in the log.
 */
export function admitFromHello(c: Cfg.Config, d: Decision, from: string, hello: { spk?: string; relays?: string[] }, log: Log): { roster: G.Roster; to: G.Member[] } | null {
  if (!d.ok || !d.group) return null;
  const gid = d.group;
  const g = Cfg.own(c.groups, gid);
  const self = me(c);
  if (!g || !self || !g.admins.includes(self.np)) { log("group", "hello from", d.name, "was for a group I no longer administer; a direct contact only"); return null; }
  const pinned = (Cfg.contactByNpub(c, from) as { pk?: string } | null)?.pk;
  const spk = typeof hello.spk === "string" && SPKI.test(hello.spk) ? hello.spk : undefined;
  if (pinned && spk && pinned !== spk) { log("group", d.name, "says a signing key different from the one pinned; not added to", g.name); return null; }
  const pk = pinned ?? spk;
  if (!pk) { log("group", d.name, "sent no signing key in the hello (joined with a spoochie older than 0.10); not added to", g.name); return null; }
  const relays = (hello.relays ?? []).filter(u => /^wss:\/\/[^\s]{1,200}$/.test(u)).slice(0, 8);
  const ch = G.change(c, gid, self, G.addMember({ np: from, pk, name: d.name, ...(relays.length ? { r: relays } : {}) }));
  if (!ch.ok) { log("group", d.name, "not added to", g.name, ch.error); return null; }
  log("group", d.name, "added to", g.name, `v${ch.roster.v}`);
  return { roster: ch.roster, to: G.recipients(ch.roster, ch.before, self.np) };
}

/** Where a roster for this person goes: what the caller knows, the roster says, or my contacts say. */
export function relaysFor(c: Cfg.Config, np: string, known?: string[]): string[] {
  if (known?.length) return known;
  const theirs = Cfg.contactByNpub(c, np)?.relays;
  return theirs?.length ? theirs : fallbackRelays();
}

const SEND_AT_ONCE = 10;

/** Sends a roster to each one and writes down when, so the daily resend does not repeat it. */
export async function sendTo(roster: G.Roster, to: { np: string; r?: string[] }[], send: Send, log: Log, now = Date.now()): Promise<number> {
  // SEND_AT_ONCE at a time, not one by one: each send waits up to 8 s for a relay that never
  // answers (primal, 2026-11-29), so one by one the CLI's 15 s gave up after two members
  // while the daemon kept sending. Not all at once either: 100 members are 600 publishes.
  const c = Cfg.load();
  let n = 0, next = 0;
  const worker = async () => {
    while (next < to.length) {
      const m = to[next++];
      const ok = await send(m.np, relaysFor(c, m.np, m.r), roster);
      // A failed send forgets the last one that went: otherwise a member who got v2 and
      // missed v3 waited a day for the resend (real test, 2026-12-01).
      if (ok) { n++; markSent(roster.id, m.np, now); } else markSent(roster.id, m.np, 0);
      log("group", roster.name, `v${roster.v}`, "sent to", (Cfg.contactByNpub(c, m.np)?.name ?? m.np.slice(0, 12)), ok ? "ok" : "FAILED");
    }
  };
  await Promise.all(Array.from({ length: Math.min(SEND_AT_ONCE, to.length) }, worker));
  return n;
}

/**
 * The daily resend. A member who was offline longer than the relays keep an envelope
 * never got the last roster, and nothing else would send it again. So an admin's daemon
 * sends the current one to each member at most once a day; the receiver drops a version
 * it already has.
 */
export const RESEND_EVERY_MS = 24 * 3600 * 1000;
export const RESENT_FILE = join(ROOT, "rosters-sent.json");

function readAll(): Record<string, number> {
  try { return existsSync(RESENT_FILE) ? JSON.parse(readFileSync(RESENT_FILE, "utf8")) : {}; } catch { return {}; }
}
function markSent(gid: string, np: string, now: number) {
  const h = readAll();
  h[`${gid}:${np}`] = now;
  ensureDirs();
  try { writeFileSync(RESENT_FILE, JSON.stringify(h), { mode: 0o600 }); } catch {}
}

export async function resendDue(send: Send, log: Log, now = Date.now()): Promise<number> {
  const c = Cfg.load();
  const self = c.nostr?.pk;
  if (!self) return 0;
  const sent = readAll();
  let n = 0;
  for (const g of Object.values(c.groups ?? {})) {
    if (!g.admins.includes(self)) continue;
    const due = g.members.filter(m => m.np !== self && !(now - (sent[`${g.id}:${m.np}`] ?? 0) < RESEND_EVERY_MS));
    if (due.length) n += await sendTo(g, due, send, log, now);
  }
  return n;
}
