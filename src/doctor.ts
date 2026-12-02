/**
 * A pass over everything that has to be right for a spoochie to arrive.
 *
 * It exists because this tool's failures are silent by nature: a relay that drops
 * events, a file with loose permissions or a dead daemon don't raise an error, they just
 * make the message not arrive and nobody notice.
 */
import { existsSync, readdirSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, SESSIONS_DIR, THREADS_DIR, DAEMON_SOCK, DAEMON_LOCK, OUTBOX_FILE } from "./paths.ts";
import { liveSessions, loosePermissions } from "./registry.ts";
import * as Cfg from "./config.ts";
import { readPolicy, type PolicyState } from "./policy.ts";
import { isMarker } from "./keychain.ts";
import * as T from "./threads.ts";
import * as Des from "./strangers.ts";

export type Check = { ok: boolean | "warn"; what: string; detail: string };

const mode = (p: string) => { try { return (statSync(p).mode & 0o777).toString(8).padStart(3, "0"); } catch { return "?"; } };

export async function check(): Promise<Check[]> {
  const out: Check[] = [];
  const c = Cfg.load();

  out.push({
    ok: existsSync(DAEMON_SOCK) && existsSync(DAEMON_LOCK),
    what: "daemon",
    detail: existsSync(DAEMON_LOCK) ? `alive, pid ${(await Bun.file(DAEMON_LOCK).text()).trim()}` : "not running",
  });
  {
    const { heartbeatAge, serviceInstalled, serviceName } = await import("./startup.ts");
    const age = heartbeatAge();
    out.push({
      ok: age !== null && age < 90,
      what: "daemon heartbeat",
      detail: age === null ? "has never beaten" : age < 90 ? `${Math.round(age)} s ago${serviceInstalled() ? `, under ${serviceName()}` : ", started by a hook (dies on restart)"}` : `${Math.round(age)} s ago: it's hung or dead`,
    });
  }

  const dirMode = mode(ROOT);
  out.push({
    ok: dirMode === "700",
    what: "directory permissions",
    detail: `${ROOT} is ${dirMode}${dirMode === "700" ? "" : ", should be 700"}`,
  });

  const loose = existsSync(SESSIONS_DIR)
    ? readdirSync(SESSIONS_DIR).filter(f => f.endsWith(".json") && loosePermissions(join(SESSIONS_DIR, f)))
    : [];
  out.push({
    ok: loose.length === 0,
    what: "inbox tokens at rest",
    detail: loose.length
      ? `${loose.length} with open permissions: ${loose.join(", ")}. chmod 600.`
      : "each registered session keeps its token at 0600, for you only",
  });

  const live = liveSessions();
  out.push({ ok: live.length > 0, what: "registered sessions", detail: live.length ? live.map(s => s.name).join(", ") : "none: the SessionStart hook is missing, or the session needs a restart" });

  const brokenSockets = live.filter(s => !existsSync(s.socket));
  if (brokenSockets.length) out.push({ ok: false, what: "inboxes", detail: `${brokenSockets.length} sessions without a socket` });

  const open = T.all().filter(t => t.state !== "closed");
  out.push({
    ok: true,
    what: "spoochies",
    detail: `${open.length} live, ${T.all().length} in total on this machine`,
  });

  out.push(policyLine(readPolicy()));
  const eff = Cfg.settings();
  out.push({
    ok: eff.guardian ? "warn" : true,
    what: "topic watcher",
    detail: eff.guardian
      ? eff.guardianCommand?.length
        ? `on, through ${eff.guardianCommand.join(" ")}: one call per message received`
        : "on: costs one Haiku call per message received, paid by the receiver"
      : "off",
  });

  out.push({
    ok: true,
    what: "transcript",
    // What is in effect, the organization's policy included, not only what the person chose.
    detail: eff.transcript ? "on: whoever opened is asked to republish on every turn" : "off",
  });

  {
    const N = await import("./nostr.ts");
    out.push({
      ok: c.nostr?.pk ? true : "warn",
      what: "Nostr",
      detail: c.nostr?.pk ? `${N.npub(c.nostr.pk).slice(0, 16)}..., relays: ${N.myRelays(c).join(", ")}` : "no key yet: it's created by `spoochie nostr`, `invite` or `join`",
    });
    const noKey = Object.values(c.contacts ?? {}).filter(k => !k.npub).map(k => k.name);
    if (noKey.length) out.push({ ok: "warn", what: "contacts without a Nostr key", detail: `${noKey.join(", ")}: no spoochie reaches them. Invite each one again: spoochie invite --name "<name>"` });
  }

  out.push(eraseSetting(c));

  out.push({
    ok: true,
    what: "aside Claude",
    detail: eff.aside === false ? "off: everything goes into your session" : `on${c.asideCopy === false ? ", in the real checkout" : ", on a clean copy of the repo"}`,
  });

  {
    const { VERSION } = await import("./version.ts");
    const { newVersionNotice } = await import("./update.ts");
    const update = await newVersionNotice();
    out.push({ ok: update ? "warn" : true, what: "version", detail: update ? `${VERSION}; ${update}` : `${VERSION}, the latest published` });
    const { heartbeatVersion, heartbeatAge, installedAgentPath, findClaude } = await import("./startup.ts");
    const c = claudeCheck(installedAgentPath(), findClaude);
    if (c) out.push(c);
    const beat = heartbeatVersion();
    const alive = (heartbeatAge() ?? Infinity) < 90;
    if (alive && beat !== VERSION) out.push({
      ok: "warn",
      what: "daemon version",
      detail: `${beat ?? "older than 0.9.1"}, and this spoochie is ${VERSION}: the daemon started before the update. Restart Claude Code and the hook swaps it`,
    });
  }

  if (existsSync(OUTBOX_FILE)) {
    try {
      const n = (JSON.parse(readFileSync(OUTBOX_FILE, "utf8")) as { msgs: unknown[] }[]).reduce((a, d) => a + d.msgs.length, 0);
      if (n) out.push({ ok: "warn", what: "outbox", detail: `${n} message(s) waiting to go out; the daemon retries every minute` });
    } catch {}
  }

  if (existsSync(THREADS_DIR)) {
    const old = T.all().filter(t => t.state === "closed" && Date.now() - (t.closedAt ?? 0) > 30 * 24 * 3600 * 1000);
    if (old.length) out.push({ ok: "warn", what: "cleanup", detail: `${old.length} spoochies closed more than a month ago` });
  }

  {
    // What the hook prints goes into THAT session's context and stays there; if
    // it failed and the person restarted, without this there's no way to find out later.
    // `arranque.txt` is the name a hook from 0.10 or earlier wrote; it is read until the next start.
    const p = [join(ROOT, "startup.txt"), join(ROOT, "arranque.txt")].find(f => existsSync(f));
    const result = lastStart(p ? readFileSync(p, "utf8") : null);
    if (result) out.push(result);
  }

  // The audit part: not "this is broken", but "this is a credential or a leftover
  // that shouldn't still be here". Security failures don't raise errors either.
  out.push(...audit(c));

  return out;
}

/**
 * The daemon launches the aside Claude by name, with the daemon's PATH. If
 * `claude` isn't there, a spoochie gets accepted and nobody handles it: on 01-10 it was exactly that,
 * and `doctor` said everything was fine, because it checked that the daemon was alive and not
 * that it could do the one thing it lives for.
 */
/** What closing deletes: the conversation on this machine, and a deletion request for
 *  what went to the relays. */
export function eraseSetting(c: Cfg.Config): Check {
  return {
    ok: true,
    what: "delete on close",
    detail: c.eraseOnClose === false ? "off: conversations stay on disk" : "on: closing deletes it on this machine and asks the relays to drop what was sent",
  };
}

/** The organization's policy file: absent is fine, broken is a FAIL, because a fleet
 *  that meant to keep the watcher on or use its own relays is not doing so. */
export function policyLine(s: PolicyState): Check {
  if (s.state === "none") return { ok: true, what: "organization policy", detail: `none (${s.path})` };
  if (s.state === "invalid") return { ok: false, what: "organization policy", detail: `${s.path} is ignored: ${s.why}` };
  const set = Object.entries(s.policy).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(", ") : v}`).join("; ");
  return { ok: true, what: "organization policy", detail: `${s.path}: ${set || "sets nothing"}` };
}

export function claudeCheck(daemonPath: string | null, find: (dirs: string[]) => string | null): Check | null {
  if (!daemonPath) return null;
  const dir = find(daemonPath.split(":"));
  return dir
    ? { ok: true, what: "claude on the daemon's PATH", detail: `${dir}/claude` }
    : { ok: false, what: "claude on the daemon's PATH", detail: `not in ${daemonPath}: an accepted spoochie can't be handled. Open a Claude Code session (the hook fixes it) or run \`spoochie register\`` };
}

/** What the SessionStart hook left written the last time it ran. */
export function lastStart(text: string | null): Check | null {
  if (!text?.trim()) return null;
  // "failed" is what hooks/session-start.sh writes; "fallo" is what it wrote up to 0.10.
  const [when, status, detail] = text.trim().split("\n")[0].split("\t");
  if (status !== "failed" && status !== "fallo") return { ok: true, what: "last hook start", detail: `${detail ?? "no detail"} (${when})` };
  return { ok: false, what: "last hook start", detail: `${detail ?? "failed with no detail"} (${when})` };
}

/**
 * What shouldn't still be on disk. Each point is a hole that existed or that can
 * open on its own just with the passing of time, and none of them raises an error by itself.
 */
/** `threads`: the spoochies on disk by default; a test passes its own, since every test file
 *  shares one SPOOCHIE_HOME and another file's closed spoochie would show up here. */
export function audit(c: Cfg.Config, now = Date.now(), threads: T.Thread[] = T.all()): Check[] {
  const out: Check[] = [];

  // Unredeemed invites: each one is a nonce that still lets a key in.
  const pending = Object.values(c.invites ?? {});
  if (pending.length) {
    const names = pending.map(i => i.name ?? i.id ?? "no name").join(", ");
    out.push({
      ok: "warn",
      what: "unredeemed invites",
      detail: `${pending.length} live (${names}): each one lets a key into your contacts until it expires (30 days, or 72 hours for a group invite)`,
    });
  }

  // Whoever tried to talk to me without being in the contacts. Everything but the key
  // is what the envelope says, and it's shown that way. If it claims to be a contact that doesn't have a Nostr
  // key yet, it's almost certainly a join that didn't arrive, and the way out is to link it by hand.
  for (const d of Des.recent(now)) {
    const theirs = d.name ? Cfg.contact(c, d.name) as { id: string; name: string; npub?: string } | null : null;
    const when = new Date(d.lastAt).toLocaleString("en-GB", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const what = d.kind === "hello" ? "joined and their key didn't get in" : d.kind === "invite" ? "tried to open a spoochie with you" : `sent you an envelope (${d.kind})`;
    const fix = theirs && !theirs.npub
      ? `if it's ${theirs.name}: spoochie contacts --bind ${theirs.id} --npub ${d.pk}`
      : "if you know them, invite them: spoochie invite --name <their name>";
    out.push({
      ok: "warn",
      what: "outside your contacts",
      detail: `${d.name ? `claims to be ${d.name}` : "no name"}, key ${d.pk.slice(0, 12)}...: ${what}, ${d.count} time(s), last on ${when}. ${fix}`,
    });
  }

  // Contacts without an ed25519 key: the group rosters they sign can't be checked, so
  // their first signature is the one that gets pinned.
  const noKey = Object.values(c.contacts ?? {}).filter(x => !x.pk);
  if (noKey.length) {
    out.push({
      ok: "warn",
      what: "contacts without a pinned key",
      detail: `${noKey.map(x => x.name).join(", ")}: until a signed envelope from them arrives, their first signature is the one that gets pinned`,
    });
  }

  // A closed spoochie with text still on disk: delete on close didn't do its job.
  const withText = threads.filter(t => t.state === "closed" && t.messages.some(m => (m.text ?? "").trim()));
  out.push({
    ok: withText.length === 0,
    what: "closed spoochies",
    detail: withText.length
      ? `${withText.length} closed spoochie(s) that still keep the text: ${withText.map(t => t.id).join(", ")}`
      : "no closed spoochie keeps text",
  });

  // Where the secrets live. Having them in the file isn't a failure, but it's worth
  // knowing: any process running as you reads a file without asking permission.
  {
    const inFile = [
      c.keys?.priv && !isMarker(c.keys.priv) ? "signing key" : null,
      c.nostr?.sk && !isMarker(c.nostr.sk) ? "Nostr key" : null,
    ].filter(Boolean);
    if (inFile.length) out.push({
      ok: "warn",
      what: "secrets in config.json",
      detail: `${inFile.join(", ")} in plain text at 0600. \`spoochie keychain on\` moves them to the system keychain (macOS, or the Secret Service on Linux): it goes from "read a file" to "ask the system for permission"`,
    });
  }

  return out;
}
