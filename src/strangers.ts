/**
 * Who has tried to talk to me without being in my contacts.
 *
 * Over Nostr, an envelope from an unknown key was dropped with one line in the daemon
 * log, and so was a rejected join hello. On 14-09 that left two people knowing nothing:
 * Adrian's join came from a 0.9.8, his hello arrived without the invite nonce, and his
 * spoochie was then dropped as "key not in contacts". Edu saw nothing, and the fix was
 * reading the relays by hand.
 *
 * What gets written down here is just enough to decide: the key, the name and the Slack
 * id the envelope CLAIMS (none of it is checked), what kind of envelope it was and when.
 * Never the subject or the text: that is not mine to keep, and what was said is deleted
 * on close. `spoochie doctor` shows it, and `spoochie contacts --bind` is the way out
 * when the person is who they say they are.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, ensureDirs, writeAtomic, migrateState } from "./paths.ts";
import { renameKeys, renameValue } from "./migrate.ts";

export type Stranger = {
  pk: string;
  /** What the envelope says. Unchecked. */
  name?: string;
  slack?: string;
  /** "hello" for a join hello, otherwise the envelope's kind. */
  kind: string;
  reason?: string;
  firstAt: number;
  lastAt: number;
  /** When the person was last interrupted about this key. */
  notifiedAt?: number;
  count: number;
};

/** The file was `desconocidos.json`, with Spanish field names, up to 0.10. It is moved
 *  the first time it is needed, and its entries read with the English names. */
const FILE = () => { const f = join(ROOT, "strangers.json"); migrateState(join(ROOT, "desconocidos.json"), f); return f; };
function fromOlderEntry(d: any): Stranger {
  renameKeys(d, { nombre: "name", motivo: "reason", primera: "firstAt", ultima: "lastAt", avisado: "notifiedAt", veces: "count" });
  renameValue(d, "kind", { hola: "hello" });
  return d;
}
const MAX = 20;
const DAY_MS = 24 * 3600_000;
export const REMEMBER_MS = 7 * DAY_MS;

function readAll(): Stranger[] {
  try { return existsSync(FILE()) ? (JSON.parse(readFileSync(FILE(), "utf8")) as unknown[]).map(fromOlderEntry) : []; } catch { return []; }
}

const clean = (s: unknown, max: number) => typeof s === "string"
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point; this text ends up in a prompt.
  ? s.replace(/[\u0000-\u001f\u007f\u2028\u2029[\]`]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || undefined
  : undefined;

/**
 * Records an attempt. Returns true if it is the first from that key in a day, which is
 * when it is worth interrupting the person; repeats only bump the count.
 */
export function record(x: { pk: string; kind: string; name?: unknown; slack?: unknown; reason?: string }, now = Date.now()): boolean {
  if (!/^[0-9a-f]{64}$/.test(x.pk)) return false;
  const all = readAll().filter(d => now - d.lastAt < REMEMBER_MS);
  const prev = all.find(d => d.pk === x.pk);
  // The day counts from the last notice, not from the last attempt: otherwise a key that
  // keeps trying every hour would never notify again.
  const fresh = !prev || now - (prev.notifiedAt ?? prev.firstAt) >= DAY_MS;
  const slack = typeof x.slack === "string" && /^[UW][A-Z0-9]{6,20}$/.test(x.slack) ? x.slack : undefined;
  const d: Stranger = {
    pk: x.pk,
    name: clean(x.name, 60) ?? prev?.name,
    slack: slack ?? prev?.slack,
    kind: clean(x.kind, 20) ?? "?",
    reason: clean(x.reason, 120),
    firstAt: prev?.firstAt ?? now,
    lastAt: now,
    count: (prev?.count ?? 0) + 1,
    notifiedAt: fresh ? now : prev?.notifiedAt,
  };
  const rest = all.filter(o => o.pk !== x.pk);
  ensureDirs();
  writeAtomic(FILE(), JSON.stringify([d, ...rest].sort((a, b) => b.lastAt - a.lastAt).slice(0, MAX)));
  return fresh;
}

export function recent(now = Date.now()): Stranger[] {
  return readAll().filter(d => now - d.lastAt < REMEMBER_MS).sort((a, b) => b.lastAt - a.lastAt);
}

export function forget(pk: string) {
  const all = readAll();
  const kept = all.filter(d => d.pk !== pk);
  if (kept.length !== all.length) writeAtomic(FILE(), JSON.stringify(kept));
}
