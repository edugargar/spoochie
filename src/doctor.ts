/**
 * A pass over everything that has to be right for a spoochie to arrive.
 *
 * It exists because this tool's failures are silent by nature: an expired
 * token, a file with loose permissions or a dead daemon don't raise an error, they just
 * make the message not arrive and nobody notice.
 */
import { existsSync, readdirSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, SESSIONS_DIR, THREADS_DIR, DAEMON_SOCK, DAEMON_LOCK, OUTBOX_FILE } from "./paths.ts";
import { liveSessions, loosePermissions } from "./registry.ts";
import * as Cfg from "./config.ts";
import type { SlackReply } from "./slack.ts";
import { readPolicy, type PolicyState } from "./policy.ts";
import { isMarker } from "./keychain.ts";
import * as T from "./threads.ts";
import * as Des from "./strangers.ts";
import { whoIs } from "./slack.ts";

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

  if (!c.slack) {
    out.push(noSlack());
  } else {
    const user = Cfg.slackToken(c), bot = Cfg.slackBotToken(c);
    const me = user ? await whoIs(user) : null;
    const theBot = bot ? await whoIs(bot) : null;
    // The user token is optional since the bot can look people up: it only
    // complains if it's set and doesn't work, not if it's missing.
    if (user) out.push({ ok: Boolean(me), what: "user token", detail: me ? `${me.user} in ${me.team}` : "is set and doesn't work" });
    out.push({ ok: Boolean(theBot), what: "bot token", detail: theBot ? `${theBot.user}` : "doesn't work or is missing" });
    if (theBot && !user) {
      // Without a user token, looking people up depends on the app having bot
      // users:read. If it doesn't, opening a spoochie by name or email fails in the only
      // place where it hurts: when writing to someone for the first time.
      const r = await fetch("https://slack.com/api/users.list?limit=1", { headers: { authorization: `Bearer ${bot}` } }).then(x => x.json() as Promise<SlackReply>).catch((): SlackReply => ({ ok: false }));
      out.push({
        ok: r.ok === true, what: "people lookup",
        detail: r.ok ? "the bot can, no user token needed"
                      : "the app needs users:read and users:read.email as BOT scopes",
      });
    }
    if (c.slack.tokenFile) {
      out.push({
        ok: !loosePermissions(c.slack.tokenFile),
        what: "token file",
        detail: `${c.slack.tokenFile} is ${mode(c.slack.tokenFile)}`,
      });
    }
  }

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
    detail: c.transcript ? "on: whoever opened is asked to republish on every turn" : "off",
  });

  {
    const N = await import("./nostr.ts");
    out.push({
      ok: c.nostr?.pk ? true : "warn",
      what: "Nostr",
      detail: c.nostr?.pk ? `${N.npub(c.nostr.pk).slice(0, 16)}..., relays: ${N.myRelays(c).join(", ")}${c.transport === "slack" ? " (threads go over Slack)" : ""}` : "no key yet: it's created by `spoochie nostr`, `invite` or `join`",
    });
    const noKey = Object.values(c.contacts ?? {}).filter(k => !k.npub).map(k => k.name);
    if (noKey.length) out.push({ ok: "warn", what: "contacts without a Nostr key", detail: `${noKey.join(", ")}: with them it goes over Slack until their spoochie (>= 0.9) sends its key` });
  }

  out.push(eraseSetting(c));

  out.push({
    ok: true,
    what: "aside Claude",
    detail: c.aside === false ? "off: everything goes into your session" : `on${c.asideCopy === false ? ", in the real checkout" : ", on a clean copy of the repo"}`,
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
/** Without Slack spoochie is complete: threads, invites and groups go over Nostr. Until
 *  0.10.1 this line said "spoochie only works on this machine", which stopped being true
 *  in 0.9 and told an organization without Slack that the tool was not for them. */
export function noSlack(): Check {
  return { ok: true, what: "Slack", detail: "not used: spoochies go over Nostr. `spoochie slack webhook <url>` adds a notice line if you want one" };
}

/** What closing deletes. Slack is named only when there is a Slack to delete from. */
export function eraseSetting(c: Cfg.Config): Check {
  const where = c.slack ? "locally and what the bot posted in Slack" : "on this machine";
  return {
    ok: true,
    what: "delete on close",
    detail: c.eraseOnClose === false ? `off: conversations stay ${c.slack ? "on disk and in Slack" : "on disk"}` : `on: closing deletes it ${where}`,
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
    const theirs = d.slack ? Cfg.contactById(c, d.slack) as { id: string; name: string; npub?: string } | null : null;
    const when = new Date(d.lastAt).toLocaleString("en-GB", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const what = d.kind === "hello" ? "joined and their key didn't get in" : d.kind === "invite" ? "tried to open a spoochie with you" : `sent you an envelope (${d.kind})`;
    const fix = theirs && !theirs.npub
      ? `if it's ${theirs.name}: spoochie contacts --bind ${theirs.id} --npub ${d.pk}`
      : "if you know them, invite them: spoochie invite --to <their id>";
    out.push({
      ok: "warn",
      what: "outside your contacts",
      detail: `${d.name ? `claims to be ${d.name}` : "no name"}${d.slack ? ` (${d.slack})` : ""}, key ${d.pk.slice(0, 12)}...: ${what}, ${d.count} time(s), last on ${when}. ${fix}`,
    });
  }

  // Contacts without an ed25519 key: their envelopes can't be checked, so they come in
  // flagged and anyone with the bot token could be the first to sign for them.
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
      c.slack?.botToken && !isMarker(c.slack.botToken) ? "bot token" : null,
    ].filter(Boolean);
    if (inFile.length) out.push({
      ok: "warn",
      what: "secrets in config.json",
      detail: `${inFile.join(", ")} in plain text at 0600. \`spoochie keychain on\` moves them to the system keychain (macOS, or the Secret Service on Linux): it goes from "read a file" to "ask the system for permission"`,
    });
  }

  // A whole team on Nostr doesn't need the shared token for anything: not to
  // open, not to notify (the notice is the local dialog), not for the thread. It's worth
  // saying, because it's the only way out of "whoever has the token is in".
  {
    const withKey = Object.values(c.contacts ?? {}).filter(x => x.npub).length;
    const total = Object.values(c.contacts ?? {}).length;
    if (total && withKey === total && c.slack?.botToken) out.push({
      ok: "warn",
      what: "you no longer need the bot token",
      detail: `your ${total} contact(s) have a Nostr key: spoochies go encrypted without passing through Slack and the notice is the system dialog. \`spoochie slack off\` removes the token from this machine; you'd only lose the DM notifications`,
    });
  }

  // The bot token in the config is the real edge of the security model. It isn't a
  // failure, but whoever has it has the bot's DM with the whole team, and it has to
  // be rotated when someone leaves.
  if (c.slack?.botToken) {
    out.push({
      ok: "warn",
      what: "bot token at rest",
      detail: `this machine keeps the team's bot token in config.json: whoever reads it can read the bot's DM with anyone and post as the bot. Rotate it when someone leaves`,
    });
  }

  return out;
}
