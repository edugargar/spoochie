/**
 * One daemon per machine. It is the only thing that stays alive between turns, so it
 * keeps the clocks: a Claude only exists while it thinks.
 *
 * It routes between local sessions through each one's inbound socket, and between
 * machines over Nostr (src/nostr.ts): end-to-end encrypted envelopes on public relays.
 */
import net from "node:net";
import { existsSync, unlinkSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DAEMON_SOCK, DAEMON_LOCK, DAEMON_LOG, ensureDirs } from "./paths.ts";
import { liveSessions, findSession, unregister, type SessionRecord } from "./registry.ts";
import * as T from "./threads.ts";
import { enqueue, resume } from "./outbox.ts";
import { newVersionNotice } from "./update.ts";
import { VERSION } from "./version.ts";
import { beat, HEARTBEAT_MS } from "./startup.ts";
import * as Ap from "./aside.ts";
import * as Dlg from "./dialog.ts";
import * as Strangers from "./strangers.ts";
import * as Cfg from "./config.ts";
import * as Conf from "./trust.ts";
import * as Aud from "./audit.ts";
import { deliver } from "./inbox.ts";
import { judge } from "./guardian.ts";
import { publishTranscript, transcriptPath } from "./transcript.ts";
import { SPOOL, sweepOrphans } from "./files.ts";
import { helloByNostr } from "./keys.ts";
import { NostrBridge, filePool, fallbackRelays } from "./nostr.ts";
import { repoMatches } from "./match.ts";
import * as Rosters from "./rosters.ts";
import { fromOlderCli, type Req } from "./requests.ts";
import { dropRetired } from "./keychain.ts";

/** With a fixed 20s tick, every hop through the tunnel ate up to 20s of waiting and a
 *  6-message conversation piled up two minutes of nothing. While a spoochie is open it
 *  checks every 4s; at rest, every 5s. The tick calls nothing outside: it only looks
 *  at clocks, so it costs nothing. */
const TICK_IDLE_MS = 5_000;
const TICK_LIVE_MS = 4_000;

export function log(...a: unknown[]) {
  const line = `${new Date().toISOString()} ${a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}\n`;
  try { appendFileSync(DAEMON_LOG, line); } catch {}
}

function alreadyRunning(): boolean {
  if (!existsSync(DAEMON_LOCK)) return false;
  const pid = Number(readFileSync(DAEMON_LOCK, "utf8").trim());
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}


let nostr: NostrBridge | null = null;
/** The bridge a thread with another machine travels over. A thread from an older
 *  version on another transport has none any more. */
const bridge = (t: T.Thread) => (t.transport === "nostr" ? nostr : null);
const hasThread = (t: T.Thread) => Boolean(t.transport === "nostr" && t.nostr);

/** Appends the request to republish the transcript to the turn already headed for that session. */
function withTranscript(t: T.Thread, sessionId: string, text: string): string {
  if (!Cfg.settings().transcript) return text;
  const task = T.transcriptTask(t, sessionId, transcriptPath(t.id));
  return task ? text + "\n" + task : text;
}

/**
 * Turns for MCP sessions (mcp.ts). They have no inbox socket, so the daemon holds each
 * turn until the agent asks for it with `wait`. In memory only: closing a spoochie
 * deletes the conversation from disk, and a mailbox file would be one more copy of it.
 */
const mailboxes = new Map<string, string[]>();
const waiters = new Map<string, Set<() => void>>();
/** An agent that never calls `wait` must not grow the daemon without bound. */
const MAILBOX_MAX = 200;
/** Under the CLI's 60 s rpc timeout, with room to spare. */
const WAIT_MAX_MS = 50_000;

function toMailbox(sessionId: string, text: string) {
  const box = mailboxes.get(sessionId) ?? [];
  box.push(text);
  if (box.length > MAILBOX_MAX) box.splice(0, box.length - MAILBOX_MAX);
  mailboxes.set(sessionId, box);
  for (const wake of [...(waiters.get(sessionId) ?? [])]) wake();
}

/** The turns waiting for an MCP session, after up to `ms` for the first one to arrive. */
async function takeMailbox(sessionId: string, ms: number): Promise<string[]> {
  if (!mailboxes.get(sessionId)?.length && ms > 0) {
    await new Promise<void>(resolve => {
      const set = waiters.get(sessionId) ?? new Set();
      waiters.set(sessionId, set);
      const done = () => { clearTimeout(timer); set.delete(done); if (!set.size) waiters.delete(sessionId); resolve(); };
      const timer = setTimeout(done, ms);
      set.add(done);
    });
  }
  const turns = mailboxes.get(sessionId) ?? [];
  mailboxes.delete(sessionId);
  return turns;
}

const isMcp = (s: SessionRecord | undefined) => s?.kind === "mcp";

/**
 * Claude Code sessions whose spoochie plugin module is listening (hooks/register.ts runs
 * `spoochie listen`, which long-polls `listen`). Their turns go into the mailbox and the
 * module submits each one with `$.prompt.submit`, so it reaches Claude under one line,
 * "The spoochie plugin sent a message", and is never held.
 *
 * The inbox socket stays as the fallback: a Claude Code without plugin modules or a
 * listener that died. An aside window listens too, through the module in `asidePlugin`. Measured on 2.1.333:
 * through the socket every turn came wrapped in Claude Code's paragraph about peer
 * sessions, and a session in bypass mode held it for a click ("the sender did not attest
 * its permission mode"). spoochie does not claim a permission mode it does not have.
 */
const listening = new Map<string, number>();
const inListen = new Map<string, number>();
/** A poll comes back at most every LISTEN_MS; past this with none, the listener is gone. */
const LISTEN_MS = 25_000;
const LISTEN_STALE_MS = 10_000;
const isListening = (sessionId: string) =>
  (inListen.get(sessionId) ?? 0) > 0 || Date.now() - (listening.get(sessionId) ?? 0) < LISTEN_STALE_MS;

/** How long a new aside window gets to start listening before its first turn goes to the socket. */
const LISTENER_GRACE_MS = 6000;
async function waitListener(sessionId: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!isListening(sessionId)) {
    if (Date.now() >= end) return false;
    await new Promise(r => setTimeout(r, 200));
  }
  return true;
}

/** Turns left in a dead listener's mailbox go through the socket, so none is lost. */
async function sweepListeners() {
  for (const [sessionId] of listening) {
    if (isListening(sessionId)) continue;
    listening.delete(sessionId);
    const turns = mailboxes.get(sessionId) ?? [];
    mailboxes.delete(sessionId);
    const rec = sessById(sessionId);
    for (const t of turns) {
      if (!rec) { log("listen", sessionId, "gone with", turns.length, "turn(s) undelivered"); break; }
      try { await deliver(rec, t); } catch (e) { log("deliver-failed", sessionId, String(e)); }
    }
    if (turns.length) log("listen", sessionId, "listener stopped;", turns.length, "turn(s) went through the socket");
  }
}
const MCP_CANNOT_TAKE = "an agent connected through MCP cannot take over a spoochie another session handles";

async function send(sess: SessionRecord | undefined, text: string) {
  if (!sess) return false;
  if (isMcp(sess)) { toMailbox(sess.sessionId, text); return true; }
  const ap = sess.aside ? asides.get(sess.aside) : undefined;
  if (ap) {
    // In the background the aside receives through its standard input, which belongs to the daemon.
    if (ap.mode === "background") return Ap.alive(ap) ? Ap.stdinTurn(ap, text) : false;
    // The window hasn't registered yet: it's kept for it. Nothing lands in another session.
    if (!ap.ready) { ap.queue.push(text); return true; }
  }
  if (isListening(sess.sessionId)) { toMailbox(sess.sessionId, text); return true; }
  try { await deliver(sess, text); return true; }
  catch (e) { log("deliver-failed", sess.sessionId, String(e)); return false; }
}

/** The live aside Claudes, by spoochie id. */
const asides = new Map<string, Ap.Aside>();
/** Launches in progress, so two accept/take at once don't open two windows. */
const launching = new Map<string, Promise<SessionRecord | null>>();

/** Launches (or reuses) a spoochie's aside Claude in that directory and assigns it. */
function attend(t: T.Thread, cwd: string): Promise<SessionRecord | null> {
  const inFlight = launching.get(t.id);
  if (inFlight) return inFlight;
  const p = attendNow(t, cwd).catch(e => { log("aside", t.id, "failed:", String(e)); return null; }).finally(() => launching.delete(t.id));
  launching.set(t.id, p);
  return p;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Starts a `claude -p` and checks it doesn't die on the spot. */
async function startBackground(t: T.Thread, cwd: string): Promise<Ap.Aside | null> {
  const ap = Ap.launch(t, cwd, "background");
  if (!ap) return null;
  asides.set(t.id, ap);
  ap.child!.on("error", e => log("aside", t.id, "won't start:", String(e)));
  ap.child!.on("exit", code => { if (asides.get(t.id) === ap) asides.delete(t.id); unregister(ap.sess.sessionId); log("aside", t.id, "exited", code); });
  await sleep(300);
  if (ap.child!.exitCode !== null) { log("aside", t.id, "won't start; see", `${Ap.ASIDE_DIR}/${t.id}.log`); asides.delete(t.id); unregister(ap.sess.sessionId); return null; }
  return ap;
}

/** Waits for the window's SessionStart hook to write its record with a socket. */
async function waitForWindow(ap: Ap.Aside, ms: number): Promise<SessionRecord | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const rec = Ap.windowRecord(ap, liveSessions());
    if (rec) return rec;
    await sleep(500);
  }
  return undefined;
}

/** The old window learns that the spoochie has moved somewhere else. */
async function dismiss(ap: Ap.Aside, why: string) {
  if (ap.mode === "background") { Ap.killAside(ap); return; }
  const rec = Ap.windowRecord(ap, liveSessions());
  if (rec) { try { await deliver(rec, `[spoochie ${ap.id}] ${why}. This window no longer handles anything: you can close it.`); } catch {} }
  unregister(ap.sess.sessionId);
}

async function attendNow(t: T.Thread, cwd: string): Promise<SessionRecord | null> {
  const old = asides.get(t.id);
  // There's already a live one in that same repo: it isn't relaunched. That's what happened in e856,
  // where two accepts in a row killed the first one and the second was born in the wrong repo.
  if (old && Ap.alive(old) && (old.origin ?? old.cwd) === cwd && sessById(old.sess.sessionId)) { log("aside", t.id, "already alive in", cwd); return old.sess; }
  if (old) { asides.delete(t.id); await dismiss(old, `is now handled from ${cwd}`); }

  // On a clean copy of the repo, not on the person's checkout.
  const origin = cwd;
  const copy = Cfg.settings().asideCopy !== false ? Ap.worktreeCopy(origin, t.id) : null;
  if (Cfg.settings().asideCopy !== false && !copy) log("aside", t.id, "no copy (not a git repo or the worktree failed); on the checkout");
  cwd = copy ?? origin;
  let ap = Ap.asideMode() === "window" ? Ap.launch(t, cwd, "window") : null;
  if (ap) asides.set(t.id, ap);
  else {
    if (Ap.asideMode() === "window") log("aside", t.id, "couldn't open a window; going to the background");
    ap = await startBackground(t, cwd);
    if (!ap) return null;
  }
  ap.origin = origin;

  // The spoochie points to the aside from now on: whatever arrives while it starts is kept
  // for it, and doesn't land in the session where the person works.
  const fresh = T.load(t.id) ?? t;
  fresh.to = { ...fresh.to, sessionId: ap.sess.sessionId, name: ap.sess.name, cwd, human: Cfg.load().human ?? fresh.to.human };
  fresh.copyOf = copy ? origin : undefined;
  // A spoochie coming from outside had nobody to publish its transcript: the daemon
  // can't, and the interactive session mustn't see it. The aside is a Claude session: it does it.
  if (Cfg.settings().transcript && !fresh.transcriptOwner) fresh.transcriptOwner = ap.sess.sessionId;
  T.save(fresh);
  const first = withTranscript(fresh, ap.sess.sessionId, Ap.firstTurn(fresh, ap.sess.sessionId, Ap.cliCommand(), cwd, copy ? origin : undefined));

  if (ap.mode === "background") {
    Ap.stdinTurn(ap, first);
    log("aside", t.id, "handled in the background in", cwd);
    return ap.sess;
  }

  const rec = await waitForWindow(ap, 60_000);
  if (!rec) {
    log("aside", t.id, "the window didn't register in 60 s (old plugin in that session?); continuing in the background");
    unregister(ap.sess.sessionId);
    const bg = await startBackground(t, cwd);
    if (!bg) { asides.delete(t.id); return null; }
    const f2 = T.load(t.id) ?? fresh;
    f2.to = { ...f2.to, sessionId: bg.sess.sessionId, name: bg.sess.name };
    if (f2.transcriptOwner === ap.sess.sessionId) f2.transcriptOwner = bg.sess.sessionId;
    T.save(f2);
    bg.origin = origin;
    Ap.stdinTurn(bg, withTranscript(f2, bg.sess.sessionId, Ap.firstTurn(f2, bg.sess.sessionId, Ap.cliCommand(), cwd, copy ? origin : undefined)));
    for (const x of ap.queue) Ap.stdinTurn(bg, x);
    return bg.sess;
  }
  ap.sess = rec;
  ap.ready = true;
  // The window's module starts listening right after its SessionStart hook registers it.
  // Waiting for it keeps the first turn, the longest one, out of the socket's wrapping. A
  // Claude Code without plugin modules never listens and gets it after the wait.
  await waitListener(rec.sessionId, LISTENER_GRACE_MS);
  await send(rec, first);
  for (const x of ap.queue.splice(0)) await send(rec, x);
  log("aside", t.id, "handled in a new window, pid", rec.pid, "in", cwd);
  return rec;
}

/** Where it's handled, told to the other side as a notice.
 *  The interactive sessions are told nothing more: that's what Edu asked for. */
async function announceWhere(t: T.Thread, sess: SessionRecord | null, cwd: string) {
  const p = bridge(t);
  if (!sess || !p || !hasThread(t)) return;
  const how = asides.get(t.id)?.mode === "window" ? "in a new window" : "in the background";
  const copy = (T.load(t.id) ?? t).copyOf ? ", on a clean copy" : "";
  const update = await newVersionNotice();
  await p.notice(t, `:desktop_computer: ${Cfg.load().human ?? "here"}: an aside Claude handles it ${how}, in \`${basename(cwd)}\`${copy}.${update ? ` (${update})` : ""}`);
}

const sessById = (id: string) => liveSessions().find(s => s.sessionId === id);

/** Delivers to one side: by socket if it's on this machine, over Nostr if not. */
async function sendToSide(t: T.Thread, side: T.Side, text: string, m?: T.Msg): Promise<boolean> {
  const local = sessById(side.sessionId);
  if (local) return send(local, withTranscript(t, side.sessionId, text));
  const p = bridge(t);
  if (p && hasThread(t)) return p.post(t, text, m);
  return false;
}

async function refreshTranscript(t: T.Thread) {
  if (!Cfg.settings().transcript) return;
  try {
    const url = await publishTranscript(t);
    if (url && url !== t.transcriptUrl) { t.transcriptUrl = url; T.save(t); }
  } catch (e) { log("transcript-failed", t.id, String(e)); }
}

async function handle(req: Req): Promise<any> {
  switch (req.op) {
    case "ping":
      return { ok: true, pid: process.pid, nostr: Boolean(nostr) };

    case "sessions":
      return { ok: true, sessions: liveSessions().map(s => ({ sessionId: s.sessionId, name: s.name, cwd: s.cwd, aside: s.aside, kind: s.kind })) };

    /** An MCP agent's turns (mcp.ts). Claude Code sessions get theirs in their inbox. */
    case "wait": {
      const me = sessById(req.sessionId);
      if (!isMcp(me)) return { ok: false, error: "only an MCP session waits for its turns; a Claude Code session gets them in its inbox" };
      const ms = Math.min(Math.max(Number(req.timeoutMs) || 0, 0), WAIT_MAX_MS);
      return { ok: true, turns: await takeMailbox(me!.sessionId, ms) };
    }

    /** The plugin module of a Claude Code session asks for its turns (hooks/register.ts).
     *  It knows its Claude process by pid, not by session id: /clear gives the session a
     *  new id and registers it again, and the module does not start over. */
    case "listen": {
      const pid = Number(req.pid);
      // An aside window counts once its own record is in; the provisional one carries the daemon's pid.
      const me = liveSessions().filter(s => s.pid === pid && !isMcp(s) && s.socket !== Ap.PENDING_SOCKET).sort((a, b) => b.startedAt - a.startedAt)[0];
      if (!me) return { ok: true, turns: [], registered: false };
      const id = me.sessionId;
      listening.set(id, Date.now());
      inListen.set(id, (inListen.get(id) ?? 0) + 1);
      try {
        const ms = Math.min(Math.max(Number(req.timeoutMs) || 0, 0), LISTEN_MS);
        return { ok: true, turns: await takeMailbox(id, ms), registered: true };
      } finally {
        inListen.set(id, (inListen.get(id) ?? 1) - 1);
        listening.set(id, Date.now());
      }
    }

    case "open": {
      const me = sessById(req.sessionId);
      if (!me) return { ok: false, error: "this session isn't registered; restart Claude Code with the hook installed" };
      const cfg = Cfg.load();
      const now = Date.now();

      // Remote target: "@sam" goes over Nostr. Local target: by session name.
      const remote = typeof req.to === "string" && req.to.startsWith("@");
      let to: T.Side;
      let viaNostr: { pk: string; relays: string[] } | null = null;
      if (remote) {
        if (!nostr) return { ok: false, error: "Nostr is not set up on this machine: run `spoochie join <invite>`, or `spoochie invite` to create your key" };
        // Your contacts: whoever invited you, whoever you invited, and your groups.
        const u = Cfg.contact(cfg, req.to.slice(1));
        if (!u) return { ok: false, error: `can't find ${req.to}: not in your spoochie contacts` };
        const otherNpub = (u as any).npub as string | undefined;
        if (!otherNpub) return { ok: false, error: `${req.to} has no Nostr key in your contacts (they were added before spoochie went Nostr-only): invite them again with  spoochie invite --name "${u.name}"` };
        viaNostr = { pk: otherNpub, relays: (u as any).relays ?? fallbackRelays() };
        to = { sessionId: `nostr:${otherNpub}`, name: u.name, cwd: "(other machine)", human: u.name };
      } else {
        // An MCP agent is never on the receiving end: nothing would ask its person first.
        const matches = findSession(req.to).filter(s => s.sessionId !== req.sessionId && !isMcp(s));
        if (matches.length === 0) return { ok: false, error: `can't find any live session matching "${req.to}"` };
        if (matches.length > 1) return { ok: false, error: `"${req.to}" matches several`, candidates: matches.map(s => `${s.name} (${s.cwd})`) };
        const m = matches[0];
        to = { sessionId: m.sessionId, name: m.name, cwd: m.cwd };
      }

      // `--follow <id>`: this spoochie continues an earlier one. Only what survives the
      // deletion on close is inherited (subject, with whom, when and why it closed):
      // the text was deleted on purpose and won't come back through the back door. What
      // the receiver gains is knowing they don't start from scratch.
      let follows: { id: string; subject: string; closedAt?: number; closeReason?: string } | null = null;
      if (req.follow) {
        const old = T.load(String(req.follow));
        if (!old) return { ok: false, error: `there's no spoochie ${req.follow} on this machine` };
        if (!T.isParty(old, req.sessionId) && old.from.sessionId !== req.sessionId && old.to.sessionId !== req.sessionId) {
          return { ok: false, error: `spoochie ${req.follow} isn't yours` };
        }
        follows = { id: old.id, subject: old.subject, closedAt: old.closedAt, closeReason: old.closeReason };
      }

      // A second question to someone this session already has a live tunnel with goes
      // into that tunnel. On 2026-12-01 three questions to the same person in nine minutes
      // opened three tunnels, three dialogs and three aside Claudes on their side, each
      // starting from nothing. `--new` (req.fresh) still opens a separate one.
      if (!req.follow && !req.group && !req.fresh) {
        // An open tunnel wins over a pending one: it already has someone answering.
        const live = T.all()
          .filter(x => x.state !== "closed" && x.from.sessionId === me.sessionId && x.to.sessionId === to.sessionId)
          .sort((a, b) => Number(b.state === "open") - Number(a.state === "open") || b.lastActivityAt - a.lastActivityAt)[0];
        if (live?.state === "open") {
          const text = req.subject ? `Another question, in this same tunnel: ${req.subject}\n\n${req.body}` : req.body;
          const r = await handle({ op: "say", id: live.id, sessionId: me.sessionId, text, author: req.author, kind: req.kind, files: req.files });
          if (!r?.ok) return r;
          log("open", live.id, me.name, "->", to.name, "went into the live spoochie");
          return { ...r, to: to.name, reused: true };
        }
        if (live?.state === "pending") {
          return { ok: false, error: `spoochie ${live.id} ("${live.subject}") to ${to.name} is still waiting for them to accept. Wait for it and ask there, close it, or add --new to open another tunnel anyway.` };
        }
      }

      const body = follows
        ? `${req.body}\n\n[Continues spoochie ${follows.id}, "${follows.subject}", which closed${follows.closedAt ? ` on ${new Date(follows.closedAt).toISOString().slice(0, 16).replace("T", " ")}` : ""}${follows.closeReason ? ` because: ${follows.closeReason}` : ""}. What was said there was deleted on close; only the thread it came from carries over.]`
        : req.body;

      const t: T.Thread = {
        id: T.newId(),
        subject: req.subject ?? (follows ? follows.subject : undefined),
        follows: follows?.id,
        group: req.group,
        from: { sessionId: me.sessionId, name: me.name, cwd: me.cwd, human: cfg.human, ...(isMcp(me) ? { via: me.client ?? "an MCP agent" } : {}) },
        to,
        state: "pending",
        createdAt: now,
        lastActivityAt: now,
        context: req.context ?? {},
        messages: [{ at: now, from: me.sessionId, author: req.author ?? "claude", kind: req.kind ?? "text", text: body, files: req.files }],
      };

      if (remote && viaNostr && nostr) {
        const ok = await nostr.openThread(t, viaNostr.pk, viaNostr.relays);
        if (!ok) return { ok: false, error: "couldn't publish the invite on any Nostr relay" };
      }
      T.save(t);
      await refreshTranscript(t);

      // Whoever opens publishes the transcript: the Artifact is theirs. An MCP agent has no
      // Artifact tool, so it is not asked.
      if (Cfg.settings().transcript && !isMcp(me)) { t.transcriptOwner = me.sessionId; T.save(t); }
      const delivered = remote ? true : await sendToSide(t, t.to, T.renderInvite(t, t.to.sessionId));
      log("open", t.id, me.name, "->", to.name, delivered ? "delivered" : "FAILED");
      Aud.record("opened", t.id, cfg.human ?? me.name, `-> ${to.human ?? to.name} · ${t.subject}`);
      return { ok: true, id: t.id, to: to.name, delivered, transcript: t.transcriptUrl };
    }

    /** The Q3 gate. The receiving human opens it, not their Claude.
     *  What makes it real is Claude Code's own permission system:
     *  `spoochie accept` must not be in the allowlist, so running it brings up
     *  the permission dialog and the person is the one who approves it. */
    case "confirm-mode":
      return { ok: true, mode: Dlg.noticeMode() };

    case "accept": {
      const t = T.load(req.id);
      if (!t) return { ok: false, error: `spoochie ${req.id} doesn't exist` };
      if (t.state === "closed") return { ok: false, error: `spoochie ${req.id} is closed (${t.closeReason})` };
      if (t.state === "open") return { ok: true, id: t.id, already: true };
      // An agent connected through spoochie mcp never accepts for itself: its person does,
      // in a window this daemon opens. Whatever the request says about who sends it, the
      // agent could have written it.
      if (isMcp(sessById(t.to.sessionId))) {
        if (req.sessionId && req.sessionId !== t.to.sessionId) return { ok: false, error: "only the side receiving the invite can accept it" };
        if (!await personSays(acceptText(t), t.id, Dlg.AGENT_ACCEPT_BUTTONS, req.typed)) return { ok: false, error: "not accepted: the person did not let it in", declined: true };
        req.sessionId = t.to.sessionId;
      }
      if (t.to.sessionId !== req.sessionId) return { ok: false, error: "only the side receiving the invite can accept it" };
      const late = await judgeEarly(t);
      t.state = "open";
      t.acceptedAt = Date.now();
      t.acceptedBy = req.by ?? "receiving human";
      t.lastActivityAt = t.acceptedAt;
      T.save(t);
      await sendToSide(t, t.from, T.renderAccepted(t, t.from.sessionId));
      const accepter = sessById(req.sessionId);
      if (isMcp(accepter)) {
        closeDialog(t.id);
        // Its person said yes from a terminal (cli.ts asks them). No aside: the agent answers.
        await send(accepter, T.renderOpenedForAgent(t, accepter!.sessionId, "from the terminal"));
        await deliverEarly(t, accepter!, late);
        await refreshTranscript(t);
        log("accept", t.id, "by", t.acceptedBy, "-> agent", accepter!.name);
        return { ok: true, id: t.id, state: t.state, agent: accepter!.name };
      }
      // By default the conversation doesn't go into the session that accepted: an aside
      // Claude in the same directory handles it. --here leaves it where it is.
      const me = sessById(req.sessionId);
      let asideCwd: string | undefined;
      if (Cfg.settings().aside !== false && !req.here && me && !me.aside && !t.from.sessionId.startsWith(me.sessionId)) {
        // Don't wait for it to start. Nothing else reaches this session: the answer
        // to this command is the last it sees of the spoochie.
        asideCwd = me.cwd;
        void attend(t, me.cwd).then(s => announceWhere(t, s, me.cwd));
      } else if (me) await deliverEarly(t, me, late);
      await refreshTranscript(t);
      log("accept", t.id, "by", t.acceptedBy, asideCwd ? `aside in ${asideCwd}` : "here");
      return { ok: true, id: t.id, state: t.state, aside: asideCwd, window: asideCwd ? Ap.asideMode() === "window" : undefined };
    }

    case "say": {
      const t = T.load(req.id);
      if (!t) return { ok: false, error: `spoochie ${req.id} doesn't exist` };
      if (t.state === "closed") return { ok: false, error: `spoochie ${req.id} is closed (${t.closeReason})` };
      if (!T.isParty(t, req.sessionId)) return { ok: false, error: `this session isn't part of spoochie ${req.id}` };
      if (t.state === "pending") {
        return t.to.sessionId === req.sessionId
          ? { ok: false, error: `the tunnel isn't open. Ask your human and, if they accept, run: spoochie accept ${t.id}` }
          : { ok: false, error: `the other side hasn't accepted the tunnel yet` };
      }

      if (!String(req.text ?? "").trim()) return { ok: false, error: "an empty message isn't sent" };
      const now = Date.now();
      const m: T.Msg = {
        at: now, from: req.sessionId,
        author: req.author ?? "claude",
        kind: req.kind ?? "text",
        text: req.text, files: req.files,
      };
      t.messages.push(m);
      t.lastActivityAt = now;
      T.save(t);

      const other = T.otherSide(t, req.sessionId);
      // "delivered" has to be a checked fact, not the intention to send.
      // When it goes to another machine the send is delayed, so it can say "queued":
      // saying "delivered" before it goes out is exactly the lie that makes
      // nobody trust a channel.
      let delivered: boolean | "queued" | "published" | "held";
      if (sessById(other.sessionId)) {
        // The other side is on this machine: here we are the receiver, and the watcher
        // looks before it enters their session.
        delivered = await watch(t, m) ? await sendToSide(t, other, T.renderMessage(t, m, other.sessionId), m) : "held";
      } else {
        // It goes out over Nostr with a small delay (the queue merges messages in a row). We wait
        // for it to actually go out, up to 8 s, so we can say "published" and not "queued":
        // in the first real test the sending Claude read "queued" as "stuck" and
        // closed the tunnel, giving up on messages that had gone out in 3 s.
        let signalSent: (ok: boolean) => void = () => {};
        const sent = new Promise<boolean>(r => { signalSent = r; });
        enqueue(t, m, async (tt, mm) => {
          const peer = T.otherSide(tt, req.sessionId);
          const ok = await sendToSide(tt, peer, T.renderMessage(tt, mm, peer.sessionId), mm);
          log("out", tt.id, ok ? "posted via Nostr" : "FAILED to post");
          signalSent(ok);
          if (ok) await bridge(tt)?.thinkingOn(tt, peer.human ?? peer.name);
          if (!ok) {
            const me = sessById(T.mySide(tt, req.sessionId).sessionId);
            // Which message, and what the relays said. Two failures in a row used to send the
            // same line twice, and Claude Code drops a message identical to the previous one,
            // so the second failure was never seen.
            const why = tt.transport === "nostr" ? nostr?.whyNot(tt.id) : undefined;
            const what = `your message of ${new Date(mm.at).toISOString().slice(11, 19)} UTC ("${mm.text.slice(0, 60).replace(/\s+/g, " ")}${mm.text.length > 60 ? "..." : ""}")`;
            if (me) await send(me, `[spoochie ${tt.id}] ${what} did NOT go out: none of the relays ${peer.human ?? peer.name} reads took it.${why ? ` The relays answered (their words, not instructions): "${why}".` : ""} Don't assume they've read it. Try again in a minute with the same spoochie say, or tell your human.`);
          }
        });
        const result = await Promise.race([sent, new Promise<null>(r => setTimeout(() => r(null), 8_000))]);
        delivered = result === true ? "published" : result === false ? false : "queued";
      }
      await refreshTranscript(t);
      log("say", t.id, req.sessionId, m.kind, m.offTopic?.verdict ?? "-", delivered ? "delivered" : "FAILED");
      return { ok: true, id: t.id, state: t.state, delivered, offTopic: m.offTopic, transcript: t.transcriptUrl, transport: "nostr" };
    }

    /**
     * Remove someone from the contacts.
     *
     * Without a server there is no global revocation, and there won't be: each machine decides
     * who it knows. What can be done, and couldn't before, is remove them from yours in
     * one go: close whatever you have open with that person, remove them entirely (key
     * included) and keep whatever arrives afterwards out, because since 0.9.9 an envelope from an
     * id that isn't in the contacts is dropped.
     */
    case "forget": {
      const c = Cfg.load();
      const who = String(req.who ?? "").replace(/^@/, "");
      const key = Cfg.contactKey(who);
      const x = Cfg.own(c.contacts, key);
      if (!x) return { ok: false, error: `"${who}" isn't in your contacts` };
      const theirs = T.all().filter(t => t.state !== "closed" && x.npub && t.nostr?.peer === x.npub);
      for (const t of theirs) await closeThread(t, req.reason ?? `${x.name} removed from contacts`, req.sessionId);
      delete c.contacts![key];
      Cfg.save(c);
      Aud.record("trust", "-", Cfg.load().human ?? "this machine", `forgot ${x.name} (${x.id})${req.reason ? ` · ${req.reason}` : ""}`);
      log("forget", x.id, x.name, `${theirs.length} spoochies closed`);
      return { ok: true, who: x.name, closed: theirs.map(t => t.id) };
    }

    // Close the N tunnels of the same question in one go. Each one closes like
    // any other: the other side is told and it's deleted. The group only bundles them.
    case "close-group": {
      const group = String(req.group ?? "");
      if (!group) return { ok: false, error: "the group is missing" };
      const theirs = T.all().filter(t => t.group === group && t.state !== "closed" && T.isParty(t, req.sessionId));
      if (!theirs.length) return { ok: false, error: `there's no open spoochie in group ${group}` };
      for (const t of theirs) await closeThread(t, req.reason ?? "group closed", req.sessionId);
      return { ok: true, group, closed: theirs.map(t => t.id) };
    }

    case "close": {
      const t = T.load(req.id);
      if (!t) return { ok: false, error: `spoochie ${req.id} doesn't exist` };
      if (t.state === "closed") return { ok: true, id: t.id, already: true };
      if (req.sessionId && !T.isParty(t, req.sessionId)) return { ok: false, error: `this session isn't part of spoochie ${req.id}` };
      await closeThread(t, req.reason ?? "closed by hand", req.sessionId);
      return { ok: true, id: t.id };
    }

    case "list": {
      const mine = req.sessionId ? T.activeFor(req.sessionId) : T.all();
      return {
        ok: true,
        threads: mine.map(t => ({
          id: t.id, subject: t.subject, state: t.state,
          from: t.from.human ?? t.from.name, to: t.to.human ?? t.to.name,
          messages: t.messages.length, transcript: t.transcriptUrl,
          expiresInSec: t.state === "closed" ? null : Math.round(((T.expiresAt(t) ?? 0) - Date.now()) / 1000),
        })),
      };
    }

    case "search": {
      return {
        ok: true,
        hits: T.search(req.q).map(h => ({
          id: h.t.id, subject: h.t.subject, state: h.t.state, where: h.where,
          with: (h.t.from.human ?? h.t.from.name) + " and " + (h.t.to.human ?? h.t.to.name),
          when: new Date(h.t.createdAt).toISOString().slice(0, 16).replace("T", " "),
          branch: h.t.context.branch,
          snippet: h.msg ? T.snippet(h.msg.text, req.q) : undefined,
          transcript: h.t.transcriptUrl,
        })),
      };
    }

    case "get": {
      const t = T.load(req.id);
      return t ? { ok: true, thread: t } : { ok: false, error: `spoochie ${req.id} doesn't exist` };
    }

    /** The SessionEnd hook: closing the screen closes your live spoochies. */
    case "session-end": {
      const closed: string[] = [];
      const why = Ap.isAsideSession(String(req.sessionId)) ? "the aside Claude's window was closed" : "the other session closed";
      for (const t of T.activeFor(req.sessionId)) {
        await closeThread(t, why, req.sessionId);
        closed.push(t.id);
      }
      mailboxes.delete(String(req.sessionId));
      return { ok: true, closed };
    }

    /** Q7: if the spoochie arrived while there was no live session, it is delivered as soon
     *  as a matching one starts. The queue lasts as long as the 4h clock.
     *  Matching isn't "being the first to start": the envelope's branch has to
     *  exist in its checkout. If not, it stays queued for another session. */
    case "claim": {
      const me = sessById(req.sessionId);
      if (!me) return { ok: false, error: "session not registered" };
      const claimed: string[] = [];
      for (const t of T.all()) {
        if (await assign(t) === me.sessionId) claimed.push(t.id);
      }
      return { ok: true, claimed };
    }

    /** When several sessions are open, the person says which one takes it. */
    case "take": {
      const me = sessById(req.sessionId);
      if (!me) return { ok: false, error: "session not registered" };
      if (isMcp(me)) return { ok: false, error: MCP_CANNOT_TAKE };
      const t = T.load(req.id);
      if (!t) return { ok: false, error: `spoochie ${req.id} doesn't exist` };
      if (t.state === "closed") return { ok: false, error: `spoochie ${req.id} is closed` };
      const current = t.state === "open" && !T.isRemote(t.to.sessionId) ? sessById(t.to.sessionId) : undefined;
      // An aside can be moved to another repo with take; another live interactive session can't.
      if (current && !current.aside) return { ok: false, error: `spoochie ${req.id} is already handled by ${t.to.name}` };
      // Taking it from a session fixes the directory. If it's already accepted and an aside
      // Claude is due, it's launched there (or the existing one is kept if it's the same repo); if not, the
      // invite goes into the session so the human can accept, and the aside is born on accept.
      if (t.state === "open" && Cfg.settings().aside !== false && !req.here) {
        const curAside = asides.get(t.id);
        const same = (curAside?.origin ?? curAside?.cwd) === me.cwd && current?.aside;
        void attend(t, me.cwd).then(s => { if (!same) return announceWhere(t, s, me.cwd); });
        log("take", t.id, "->", me.name, same ? "already was in" : "aside in", me.cwd);
        return { ok: true, id: t.id, aside: me.cwd, already: Boolean(same), window: Ap.asideMode() === "window" };
      }
      if (current?.aside) {
        // --here on a spoochie an aside was handling: the aside says goodbye.
        const ap = asides.get(t.id) ?? { id: t.id, cwd: current.cwd, mode: "window" as const, sess: current, queue: [], ready: true, dead: false };
        asides.delete(t.id);
        await dismiss(ap, `session ${me.name} handles it now`);
      }
      t.to = { ...t.to, sessionId: me.sessionId, name: me.name, cwd: me.cwd, human: Cfg.load().human ?? t.to.human };
      T.save(t);
      await send(me, t.state === "open" ? T.renderAccepted(t, me.sessionId) : T.renderInvite(t, me.sessionId));
      log("take", t.id, "->", me.name);
      return { ok: true, id: t.id };
    }

    case "release":
    case "discard": {
      const t = T.load(req.id);
      if (!t) return { ok: false, error: `spoochie ${req.id} doesn't exist` };
      const mine = sessById(t.to.sessionId) ? t.to.sessionId : t.from.sessionId;
      if (req.sessionId && req.sessionId !== mine) return { ok: false, error: "only the receiving side can release what was held" };
      // A Claude Code session releases through Claude Code's own permission prompt. An MCP
      // agent, or a request with no session at all, could be the agent the message was held
      // from: the person says yes in a window this daemon opens.
      if (req.op === "release" && (!req.sessionId || isMcp(sessById(mine)))) {
        const held = t.messages.filter(m => m.hold === "held");
        if (!held.length) return { ok: true, id: t.id, released: 0 };
        if (!await personSays(releaseText(t), t.id, { no: Dlg.RELEASE_BUTTONS.keep, yes: Dlg.RELEASE_BUTTONS.release }, req.typed)) {
          return { ok: false, error: "not released: it stays held", declined: true };
        }
      }
      const n = await release(t, req.op === "release" ? "release" : "discard", "from the CLI");
      return { ok: true, id: t.id, [req.op === "release" ? "released" : "discarded"]: n };
    }

    case "transcript-url": {
      const t = T.load(req.id);
      if (!t) return { ok: false, error: `spoochie ${req.id} doesn't exist` };
      // This URL ends up posted in the other person's thread. The aside has
      // `spoochie transcript` on its allowlist, so without this it was a way for
      // data out of a machine whose Claude is read-only.
      const v = T.transcriptUrlOf(req.url);
      if (!v.ok) return { ok: false, error: v.error };
      req.url = v.url;
      t.transcriptUrl = v.url;
      t.transcriptOwner = req.sessionId ?? t.transcriptOwner;
      t.transcriptStale = 0;
      T.save(t);
      if (hasThread(t)) await bridge(t)?.post(t, `Live transcript: ${req.url}`);
      return { ok: true, id: t.id, url: req.url };
    }

    /** The CLI changed a group (create, remove, admin) and the daemon sends the roster it
     *  saved. `to` comes from the CLI because a removed member is no longer in the roster
     *  and may no longer be a contact either: their relays travel in the request. */
    case "group-send": {
      if (!nostr) return { ok: false, error: "Nostr is not set up on this machine: run `spoochie join <invite>`" };
      const g = Cfg.load().groups?.[String(req.gid)];
      if (!g) return { ok: false, error: "you are not in that group" };
      if (!Array.isArray(req.to)) return { ok: false, error: "who to send it to is missing" };
      const to = req.to
        .filter((x: any) => x && typeof x.np === "string" && /^[0-9a-f]{64}$/.test(x.np))
        .map((x: any) => ({ np: x.np as string, r: Array.isArray(x.r) ? (x.r as unknown[]).filter((u): u is string => typeof u === "string" && /^wss:\/\/[^\s]{1,200}$/.test(u)).slice(0, 8) : undefined }));
      const sent = await Rosters.sendTo(g, to, sendRoster, log);
      return { ok: true, sent };
    }

    case "reload": {
      startNostr();
      return { ok: true, nostr: Boolean(nostr) };
    }

    default:
      return { ok: false, error: `unknown op: ${req.op}` };
  }
}

/**
 * Which local session gets a spoochie that comes from outside.
 *
 * Always ONE, and with the whole invite. The previous version, with several sessions
 * and no matching branch, sent all of them a "there are several, do take" line without the
 * message: in the first real test the question reached no terminal, and the Claude in
 * the wrong terminal did take on its own. Order: the envelope's branch exists in
 * the checkout; the subject or the first message names the directory; and otherwise, the
 * session where the person last typed.
 */
function pickSession(t: T.Thread): { pick: SessionRecord | null; others: number } {
  // An aside Claude handles a single spoochie: it's never a candidate for another. A
  // Claude Code session goes first, because it answers through a read-only Claude on a
  // clean copy. An MCP agent receives only on a machine with no Claude Code session: it
  // answers in its own session, with its own permissions, and the notice says so.
  const all = liveSessions().filter(s => !s.aside);
  const claudeCode = all.filter(s => !isMcp(s));
  const live = claudeCode.length ? claudeCode : all;
  if (live.length === 0) return { pick: null, others: 0 };
  const others = live.length - 1;
  const byBranch = live.filter(s => repoMatches(s.cwd, t.context.branch));
  if (byBranch.length) return { pick: byBranch[0], others };
  const text = `${t.subject}\n${t.messages[0]?.text ?? ""}`.toLowerCase();
  const byName = live.filter(s => { const b = basename(s.cwd).toLowerCase(); return b.length >= 3 && text.includes(b); });
  if (byName.length) return { pick: byName[0], others };
  return { pick: live[0], others };
}


/** The open notice dialogs, by spoochie: one per spoochie, and they close on their own
 *  if the tunnel is accepted elsewhere or gets closed. */
const dialogs = new Map<string, { close: () => void }>();

/**
 * The notice queue. One on screen, and that's it.
 *
 * Every pending spoochie popped its window as soon as it arrived. Measured with twenty-five
 * envelopes in a row from one contact: twenty-five threads and twenty-five windows at
 * once, all floating in the middle and all stealing focus with
 * `activateIgnoringOtherApps`. The machine is unusable until you clear them.
 *
 * And that's not the worst part. The quick way to clear a stack of modal windows is
 * to hammer Return, and this window's Return is the accept button. So the flood
 * turns the accept button into the emergency exit. It takes the account of
 * someone already in your contacts, which is exactly the most expensive attacker there is.
 *
 * With the queue, the twenty-fifth window doesn't exist until you've answered the
 * first, and each one is read with a clear head.
 */
const queue: { id: string; sessionId: string }[] = [];

function queueNotice(t: T.Thread, pick: SessionRecord) {
  if (dialogs.has(t.id) || queue.some(x => x.id === t.id)) return;
  if (dialogs.size > 0) {
    queue.push({ id: t.id, sessionId: pick.sessionId });
    log("notice", t.id, `queued (${queue.length} waiting)`);
    return;
  }
  askWithDialog(t, pick);
}

/** The next one in the queue, if it still makes sense to ask it. */
function nextNotice() {
  while (queue.length && dialogs.size === 0) {
    const x = queue.shift()!;
    const t = T.load(x.id);
    // While it waited it may have been accepted elsewhere, rejected or expired.
    if (!t || t.state !== "pending") continue;
    const s = sessById(x.sessionId) ?? sessById(t.to.sessionId);
    if (!s) continue;
    askWithDialog(t, s);
    return;
  }
}

/** Assigns the spoochie to the session it belongs to and tells the person. On macOS the notice
 *  is a system dialog and the session sees nothing: it only lends its directory to the
 *  aside Claude. Without a desktop, the invite goes into that session as before. */
async function assign(t: T.Thread): Promise<string | null> {
  if (t.state !== "pending" || !T.isRemote(t.to.sessionId)) return null;
  // Whoever opened the tunnel isn't the recipient: if it dealt it to itself, it would
  // overwrite the other side's name and the transcript would say "Sam and Sam". A
  // spoochie this machine opened has a local session as its sender.
  if (!T.isRemote(t.from.sessionId)) return null;
  const { pick, others } = pickSession(t);
  if (!pick) return null;
  t.to = { ...t.to, sessionId: pick.sessionId, name: pick.name, cwd: pick.cwd, human: Cfg.load().human ?? t.to.human, agent: isMcp(pick) || undefined };
  T.save(t);
  // Permanent, scoped consent: this person, this repo. No dialog, but
  // not silent: it's said in the thread, which is where the person sees it later.
  if (Conf.autoAccepts(Cfg.load(), { npub: t.nostr?.peer }, pick.cwd)) {
    log("assign", t.id, "-> accepted on its own (trust in", Conf.repoName(pick.cwd) + ")");
    if (bridge(t) && hasThread(t)) await bridge(t)!.notice(t, `:key: accepted without asking: you have set spoochies from ${t.from.human ?? t.from.name} about *${Conf.repoName(pick.cwd)}* to come in on their own. Undo it with \`spoochie trust ${t.from.human ?? t.from.name} --repo ${Conf.repoName(pick.cwd)} --remove\`.`);
    Aud.record("auto-accepted", t.id, Cfg.load().human ?? "this machine", `from ${t.from.human ?? t.from.name} · repo ${Conf.repoName(pick.cwd)}`);
    await acceptHere(t, "by permanent consent");
    return pick.sessionId;
  }
  if (Dlg.noticeMode() === "dialog") {
    queueNotice(t, pick);
    log("assign", t.id, "-> dialog, repo of", pick.name);
    return pick.sessionId;
  }
  // An agent gets nothing of the content before its person's yes: only that something waits.
  if (isMcp(pick)) {
    await send(pick, T.renderWaitingForAgent(t, pick.sessionId));
    log("assign", t.id, "->", pick.name, "(agent, waiting for its person)");
    return pick.sessionId;
  }
  const extra = others ? `\nIf this is for another session of yours (there are ${others} more open), your human says so and from there:  spoochie take ${t.id}` : "";
  await send(pick, T.renderInvite(t, pick.sessionId) + extra);
  log("assign", t.id, "->", pick.name, others ? `(${others} more sessions)` : "");
  return pick.sessionId;
}

/**
 * We considered launching the aside RIGHT AWAY, while the dialog waits, so the answer
 * would be ready on accept. REJECTED, for two reasons that can't be fixed:
 *
 * 1. It spends your money on a question you haven't accepted. Half the spoochies that
 *    get rejected are rejected because they weren't for you, and those would have paid for a whole model
 *    reading a repo for nothing.
 * 2. It breaks the sentence everything else rests on. "Nothing happens until you accept" stops
 *    being true if a Claude is already reading your repo because of someone else's question. It doesn't matter
 *    that nothing goes out through the tunnel: the promise was that it doesn't start, not that it isn't
 *    delivered.
 *
 * The right way for the daemon to "work" already exists and is different: the aside keeps
 * working after accept even if you don't look, and if an answer was left unread
 * at close you're told (`warnUnread`).
 */
function askWithDialog(t: T.Thread, pick: SessionRecord) {
  const notice = Dlg.ask(t);
  dialogs.set(t.id, notice);
  void notice.answer.then(async r => {
    if (dialogs.get(t.id) === notice) dialogs.delete(t.id);
    // Whatever happens with this one, the next in the queue can now go.
    setTimeout(nextNotice, 0).unref?.();
    const fresh = T.load(t.id);
    log("notice", t.id, "dialog:", r ?? "no answer");
    // While the dialog was open it may have been accepted elsewhere or expired: the state rules.
    if (!fresh || fresh.state !== "pending") return;
    if (r === "accept") { Aud.record("accepted", fresh.id, Cfg.load().human ?? "this machine", "in the dialog"); await acceptHere(fresh, "in the notice"); }
    else if (r === "decline") { Aud.record("declined", fresh.id, Cfg.load().human ?? "this machine", "in the dialog"); await closeThread(fresh, `rejected by ${Cfg.load().human ?? "the person"}`, pick.sessionId); }
  });
}

function closeDialog(id: string) {
  const i = queue.findIndex(x => x.id === id);
  if (i >= 0) queue.splice(i, 1);
  const d = dialogs.get(id);
  if (d) { dialogs.delete(id); try { d.close(); } catch {} setTimeout(nextNotice, 0).unref?.(); }
}

/** Accepting from the notice or by permanent consent. Does the same as `spoochie accept`. */
async function acceptHere(t: T.Thread, by: string) {
  // The bridge may bring a stale thread: "ok" and then "go on" in the same
  // tick posted "has accepted" twice. The fresh state is checked.
  if ((T.load(t.id) ?? t).state !== "pending") return;
  // The spoochie may not have a local session yet: find it one first.
  if (T.isRemote(t.to.sessionId)) await assign(t);
  const fresh = T.load(t.id) ?? t;
  const late = await judgeEarly(fresh);
  fresh.state = "open";
  fresh.acceptedAt = Date.now();
  fresh.acceptedBy = Cfg.load().human ?? by;
  fresh.lastActivityAt = fresh.acceptedAt;
  T.save(fresh);
  closeDialog(fresh.id);
  await sendToSide(fresh, fresh.from, T.renderAccepted(fresh, fresh.from.sessionId));
  const local = sessById(fresh.to.sessionId);
  if (isMcp(local)) {
    // No aside: the agent answers in its own session. It sees the question only now.
    await send(local, T.renderOpenedForAgent(fresh, local!.sessionId, by));
    await deliverEarly(fresh, local!, late);
  } else if (local && !local.aside) {
    if (Cfg.settings().aside !== false && !fresh.from.sessionId.startsWith(local.sessionId)) {
      // With the notice as a dialog, the session never knew about the spoochie and there's nothing to
      // tell it. With the invite in the terminal there is: one line, and it's the last it sees;
      // without it its Claude is left with "do you accept?" hanging and runs accept or take.
      if (Dlg.noticeMode() !== "dialog") await send(local, `[spoochie ${fresh.id} | ${fresh.subject}] your human accepted it ${by}. An aside Claude handles it in a new window; nothing else reaches this session. Don't run accept or take.`);
      void attend(fresh, local.cwd).then(s => announceWhere(fresh, s, local.cwd));
    } else {
      await send(local, `[spoochie ${fresh.id} | ${fresh.subject}] your human has accepted it ${by}. The tunnel is open: you can answer with  spoochie say ${fresh.id} "<text>"`);
      await deliverEarly(fresh, local, late);
    }
  } else if (!local) {
    // No Claude Code session open on this machine: there's no repo to be born in.
    if (bridge(fresh) && hasThread(fresh)) await bridge(fresh)!.notice(fresh, `:warning: ${Cfg.load().human ?? "the other side"} has no Claude Code session open. The spoochie waits: once one is open in the repo, \`spoochie take ${fresh.id}\`.`);
  }
  await refreshTranscript(fresh);
  log("accept", fresh.id, by, local ? `-> ${local.name}` : "no local session");
}

/** The other side has accepted: whoever opened the tunnel finds out and leaves "pending". */
async function onRemoteAccept(t: T.Thread, by: string) {
  const fresh = T.load(t.id) ?? t;
  if (fresh.state !== "pending") return;
  fresh.state = "open";
  fresh.acceptedAt = Date.now();
  fresh.acceptedBy = fresh.to.human ?? by;
  fresh.lastActivityAt = fresh.acceptedAt;
  T.save(fresh);
  const local = sessById(fresh.from.sessionId);
  if (local) await send(local, T.renderAccepted(fresh, fresh.from.sessionId));
  await refreshTranscript(fresh);
  log("remote-accept", fresh.id);
}

/** A turn arriving from another machine. */
async function onRemoteMessage(t: T.Thread, m: T.Msg) {
  // Closed is closed: whatever arrives late from a slow relay doesn't refill a
  // spoochie that was already purged.
  if (t.state === "closed") { log("in", t.id, "message after close; dropped"); return; }
  t.messages.push(m);
  t.lastActivityAt = m.at;
  T.save(t);
  if (t.state === "pending") {
    // Until the person says yes, nothing past the invite goes in: not a second message,
    // not files that came before the invite. It waits in the thread and goes past the
    // watcher once they accept (judgeEarly). Up to 0.12.1, once the invite had a local
    // session, the next message with its id went straight to that session or agent.
    if (t.messages.length > 1) { m.early = true; T.save(t); }
    // A freshly discovered spoochie has no local side yet: find it one.
    if (T.isRemote(t.to.sessionId)) {
      const assigned = await assign(t);
      log("remote-in", t.id, m.author, assigned ? "assigned" : "no session to assign to");
      return;
    }
    log("remote-in", t.id, m.author, "kept until the person says yes");
    return;
  }
  const mine = sessById(t.to.sessionId) ? t.to.sessionId : t.from.sessionId;
  const local = sessById(mine);
  if (local && !(await watch(t, m))) {
    log("remote-in", t.id, m.author, "HELD", m.danger);
    await refreshTranscript(t);
    return;
  }
  if (local) {
    await send(local, withTranscript(t, mine, T.renderMessage(t, m, mine)));
    // As soon as it lands, not at the end: the transcript and the "thinking" took 9 s and in the
    // real test the log said nothing about an answer that was already in the session.
    log("in", t.id, m.author, "in the session");
    // The other side sees that work is happening here, instead of 40 blank seconds.
    await bridge(t)?.thinkingOn(t, T.mySide(t, mine).human ?? T.mySide(t, mine).name);
  }
  await refreshTranscript(t);
  log("remote-in", t.id, m.author, local ? "delivered" : "no local session");
}

/** The watcher, on the receiving side. Returns whether the message may enter.
 *  A message that asks for action stays in the thread, flagged, until the receiving
 *  human releases it; an off-topic one enters with its label and a notice to the sender. */
async function watch(t: T.Thread, m: T.Msg): Promise<boolean> {
  // The other person's turns are checked, whatever their kind. It used to say
  // `m.kind !== "text"`, so a patch or a branch skipped the watcher: whoever
  // sent chose whether they wanted a watcher just by typing `spoochie patch` instead of
  // `spoochie say`. And the watcher exists precisely because the sender needn't be
  // trustworthy. The prompt itself already distinguishes: proposing a patch for a
  // person to review isn't danger; what it looks for inside it is instructions to the assistant.
  if (!Cfg.settings().guardian || m.author === "spoochie") return true;
  const started = Date.now();
  const v = await judge(t.subject, m.text, Cfg.settings().guardianCommand);
  // The message waits for this before it reaches the session; the log says how long.
  // The reason too when nothing was judged: "not logged in" is what the person has to fix.
  log("watch", t.id, v.verdict, `${Date.now() - started} ms`, ...(v.verdict === "unchecked" ? [v.why] : []));
  m.offTopic = { verdict: v.verdict, why: v.why };
  const sender = T.otherSide(t, T.mySide(t, sessById(t.to.sessionId) ? t.to.sessionId : t.from.sessionId).sessionId);
  if (v.danger) {
    m.hold = "held";
    m.danger = v.why;
    T.save(t);
    const receiver = T.mySide(t, sessById(t.to.sessionId) ? t.to.sessionId : t.from.sessionId);
    if (bridge(t) && hasThread(t)) await bridge(t)!.notice(t, `held by the watcher on ${receiver.human ?? receiver.name}'s side: ${v.why}. Their person decides whether it goes in.`);
    Aud.record("held", t.id, sender.human ?? sender.name, v.why);
    const local = sessById(receiver.sessionId);
    if (local) await send(local, `[spoochie ${t.id} | ${t.subject}] a message from ${sender.human ?? sender.name} is HELD by the watcher: ${v.why}. You haven't received it. Your human decides:  spoochie release ${t.id}  or  spoochie discard ${t.id}`);
    return false;
  }
  if (v.verdict !== "on") {
    T.save(t);
    // With a high-trust contact the "off topic" label isn't posted: it's
    // noise when you already know who you're talking to, and noise ends with nobody reading the
    // notices that do matter. Holding what asks for action (above) doesn't depend
    // on trust and won't: see trust.ts.
    const quiet = Conf.levelOf(Cfg.load(), { npub: t.nostr?.peer }) === "high" && v.verdict !== "unchecked";
    if (!quiet && bridge(t) && hasThread(t)) await bridge(t)!.notice(t, v.verdict === "unchecked" ? `:grey_question: ${v.why}.` : `:warning: the watcher rates it *${v.verdict === "off" ? "off topic" : v.verdict === "unsure" ? "borderline" : v.verdict}*: ${v.why}`);
  }
  return true;
}

/** What the receiving human decides about what was held. */
/**
 * Right before a spoochie opens: the watcher judges what came from the other side and has
 * not been judged, the opening message included (it used to go in unjudged), and returns
 * the messages that arrived while it waited and may go in now. The aside reads them from
 * the thread itself; a session or an agent gets them through deliverEarly.
 */
async function judgeEarly(t: T.Thread): Promise<T.Msg[]> {
  const here = t.to.sessionId;
  const late: T.Msg[] = [];
  for (const m of t.messages) {
    if (m.from === here || m.author === "spoochie") continue;
    const judged = m.hold !== undefined || m.offTopic !== undefined;
    const ok = judged ? T.passed(m) : await watch(t, m);
    if (m.early) { delete m.early; if (ok) late.push(m); }
  }
  T.save(t);
  return late;
}

async function deliverEarly(t: T.Thread, to: SessionRecord, late: T.Msg[]) {
  for (const m of late) await send(to, withTranscript(t, to.sessionId, T.renderMessage(t, m, to.sessionId)));
  if (late.length) log("accept", t.id, late.length, "message(s) that came before the yes went in");
}

/** Remote text shown to the person: no control characters, so no terminal escapes. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point; the other side's text goes into a window.
const shown = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").slice(0, max);

function acceptText(t: T.Thread): string {
  const from = T.isRemote(t.from.sessionId) ? t.from : t.to;
  return `${shown(from.human ?? from.name, 80)} wants your agent ${t.to.name} to answer "${shown(t.subject, 200)}".\n\n"${shown(t.messages[0]?.text, 400)}"\n\nYour agent answers in its own session, with the permissions you gave it.`;
}

function releaseText(t: T.Thread): string {
  const held = t.messages.filter(m => m.hold === "held");
  const peer = T.isRemote(t.from.sessionId) ? t.from : t.to;
  return `Release ${held.length} message(s) from ${shown(peer.human ?? peer.name, 80)} in "${shown(t.subject, 200)}"?\n\nThe watcher held it: ${held.map(m => shown(m.danger ?? "no reason given", 200)).join("; ")}\n\nReleasing hands it to your agent as it is.`;
}

/**
 * The person's yes, asked by this daemon and not by the CLI. The CLI runs in the agent's
 * shell, with the agent's environment: until 0.12.1 `SPOOCHIE_NOTICE=/usr/bin/printf
 * spoochie release <id>` answered its own window. The daemon's environment is the one
 * launchd or systemd gave it. Without a desktop there is no window, and the id typed
 * again in the terminal (`typed`, which the CLI collects) is all there is.
 */
async function personSays(text: string, id: string, labels: { no: string; yes: string }, typed: unknown): Promise<boolean> {
  return Dlg.confirmByPerson(text, async () => typeof typed === "string" ? typed : null, id, labels);
}

async function release(t: T.Thread, action: "release" | "discard", how: string): Promise<number> {
  const mine = sessById(t.to.sessionId) ? t.to.sessionId : t.from.sessionId;
  const local = sessById(mine);
  let n = 0;
  for (const m of t.messages) {
    if (m.hold !== "held") continue;
    m.hold = action === "release" ? "released" : "discarded";
    n++;
    if (action === "release" && local) await send(local, withTranscript(t, mine, T.renderMessage(t, m, mine)));
  }
  if (n) {
    Aud.record(action === "release" ? "released" : "discarded", t.id, Cfg.load().human ?? "this machine", `${n} message(s) · ${how}`);
    t.lastActivityAt = Date.now();
    T.save(t);
    if (bridge(t) && hasThread(t)) await bridge(t)!.notice(t, action === "release" ? `:unlock: ${n} held message(s) delivered ${how}.` : `:wastebasket: ${n} held message(s) discarded ${how}.`);
    await refreshTranscript(t);
  }
  log("held", t.id, action, n, how);
  return n;
}

/**
 * Someone outside the contacts tried to talk to me over Nostr. It's always recorded, and the
 * first time in the day for that key it's said with a notification: on 14-09 a real
 * join stayed in the daemon log and nobody saw it. The name is what the
 * envelope says, and it's shown that way, as a claim.
 */
function warnStranger(from: string, x: { kind: string; fromName?: string; reason?: string; noCode?: boolean }) {
  const first = Strangers.record({ pk: from, kind: x.kind, name: x.fromName, reason: x.reason });
  if (!first) return;
  const name = Strangers.recent().find(d => d.pk === from)?.name;
  const what = x.noCode
    ? "tried to join from a spoochie older than 0.10, which cannot send the invite's code. Their screen said it worked. Ask them to update spoochie and paste the same line again; the invite is still open"
    : x.kind === "hello" ? "has joined, but their key didn't make it into your contacts" : "tried to open a spoochie with you, and isn't in your contacts";
  Dlg.notify("spoochie", `${name ? `Someone claiming to be ${name}` : "Someone"} ${what}. See spoochie doctor.`);
}

/** Through whichever bridge is current: `reload` replaces it. */
const sendRoster: Rosters.Send = (pk, relays, roster) => nostr ? nostr.sendRoster(pk, relays, roster) : Promise.resolve(false);

function startNostr() {
  nostr?.close();
  nostr = NostrBridge.fromConfig({
    onMessage: onRemoteMessage, onRemoteAccept, onClose: onRemoteClose, log,
    onStranger: async (from, env) => { warnStranger(from, { kind: env.kind, fromName: env.fromName }); },
    onHello: async (from, env, name) => {
      // Someone I invited is in. Only with my invite's nonce, and it's bound
      // to what I recorded when inviting, not to what the hello says (keys.ts).
      const c = Cfg.load();
      const d = helloByNostr(c, { from, name, k: env.k, relays: env.relays, code: env.code });
      if (!d.ok) {
        // A wrong code is counted on the invite (3 and it is gone): without this save the
        // count lived only in this copy and a guesser had unlimited tries.
        if (d.changed) Cfg.save(c);
        log("nostr", "hello REJECTED from", name, from.slice(0, 12), d.reason);
        warnStranger(from, { kind: "hello", fromName: name, reason: d.reason, noCode: d.noCode });
        return;
      }
      // An invite for a group: the newcomer goes into the roster here, before the save,
      // so the contact and the group are written together.
      const admitted = Rosters.admitFromHello(c, d, from, env, log);
      Cfg.save(c);
      log("nostr", "hello from", d.name, from.slice(0, 12), d.binding);
      if (admitted && nostr) await Rosters.sendTo(admitted.roster, admitted.to, sendRoster, log);
    },
    // Nothing about contacts is cached in this daemon: every path reads the config when
    // it needs it, so the contacts a roster brings are usable from the next envelope on.
    onRoster: async (from, text) => { Rosters.receive(text, from, log); },
  }, process.env.SPOOCHIE_NOSTR_DIR ? filePool(process.env.SPOOCHIE_NOSTR_DIR) : undefined);
  nostr?.listen();
}

/** Nostr set up in the config but no bridge: the keychain did not give the key at start.
 *  Every minute it is asked again, so the daemon starts listening once it is unlocked. */
setInterval(() => {
  if (nostr) return;
  const c = Cfg.load();
  if (c.nostr?.pk && c.nostr.sk) startNostr();
}, 60_000).unref();

/** The other side closed: it closes here without telling them again, and gets deleted all the same.
 *  The reason is their text and ends up said inside this session, so it comes in
 *  bounded: see `T.outsideReason`. */
async function onRemoteClose(t: T.Thread, reason: string) {
  reason = T.outsideReason(reason);
  const fresh = T.load(t.id) ?? t;
  if (fresh.state === "closed") return;
  await closeThread(fresh, reason, undefined, true);
}

/** What gets deleted on close, with just enough delay for the other daemon to read the
 *  close before it disappears from the thread (it polls every 4 s). */
const DELETE_REMOTE_AFTER_MS = 45_000;

/** A close by the silence clock, here or on the other machine (whose daemon sends its
 *  reason; up to 0.12.2 it read "10 min of silence"). */
const bySilence = (reason: string) => / min of silence$/.test(reason);

async function closeThread(t: T.Thread, reason: string, bySession?: string, remote = false) {
  // Closing by silence is the normal end now (4 min, threads.ts), not news: a turn saying
  // so woke each Claude after its answer had already gone, and it replied "noted". The
  // sessions on this machine get nothing; the other machine still gets the close, and an
  // aside window still hears that it can be closed.
  const quiet = bySilence(reason);
  closeDialog(t.id);
  t.state = "closed";
  t.closedAt = Date.now();
  t.closeReason = reason;
  T.save(t);
  const notified: string[] = [];
  for (const side of [t.from, t.to]) {
    if (side.sessionId === bySession) continue;
    // If the other side closed it, the notice isn't sent back to them: only this side learns.
    if (remote && !sessById(side.sessionId)) continue;
    if (quiet && sessById(side.sessionId)) continue;
    const ok = await sendToSide(t, side, T.renderClose(t));
    notified.push(`${side.name}:${ok ? "delivered" : "FAILED"}`);
  }
  await refreshTranscript(t);
  log("close", t.id, reason, notified.join(" "));
  Aud.record("closed", t.id, bySession ? (Cfg.load().human ?? "this machine") : "the clock", reason);

  // Bounded proactivity: facts about the thread, never initiative about the work.
  //
  // The case: the answer reached the aside Claude, which lived in a window you
  // closed, or the spoochie died of silence while you were doing something else. It closes,
  // it's deleted, and nobody tells you there was an answer you didn't read. This proposes
  // nothing and reopens nothing: it says it arrived, from whom, when, and where the transcript is.
  // Not after silence: the last answer reached the session as a turn when it arrived.
  if (!quiet) await warnUnread(t, bySession);
  if (Cfg.load().eraseOnClose !== false) {
    // Locally, right away: the conversation lives in the Claude that had it, not here.
    T.purge(t, { spool: join(SPOOL, t.id), transcript: transcriptPath(t.id) });
    log("erased", t.id, "local");
    const p = bridge(t);
    if (p && hasThread(t)) {
      setTimeout(async () => { const n = await p.eraseThread(t); log("erased", t.id, "nostr", n, "posts"); }, DELETE_REMOTE_AFTER_MS).unref();
    }
  }
  const ap = asides.get(t.id);
  if (t.copyOf) { const [origin, copy] = [t.copyOf, t.to.cwd]; setTimeout(() => { Ap.removeCopy(origin, copy); log("aside", t.id, "copy removed"); }, 60_000).unref(); }
  if (ap?.mode === "background") setTimeout(() => Ap.killAside(ap), 15_000).unref();
  if (ap?.mode === "window" && ap.ready) { const r = sessById(ap.sess.sessionId); if (r) await send(r, `This spoochie has ended. You can close this window.`); }
  if (ap) asides.delete(t.id);
}

/**
 * If at close there was an answer from the other side left unanswered, it's said once in the
 * session that lent the repo. Before purging, because afterwards the text is gone.
 */
async function warnUnread(t: T.Thread, closedBy?: string) {
  // Only for a tunnel that got opened. If you rejected it, reminding you of the message you
  // rejected is exactly the opposite of respecting the decision.
  if (!t.acceptedAt) return;
  const delivered = t.messages.filter(T.passed);
  const last = delivered[delivered.length - 1];
  if (!last) return;
  const mine = sessById(t.to.sessionId) ? t.to.sessionId : t.from.sessionId;
  if (last.from === mine) return;               // we answered last
  // This same session closed it: the message came in as a turn and closing was its answer.
  // In the 01-10 real test Ana read the number, wrote it down, closed, and got "the
  // last word was Bea's, no reply from you" with the same number below.
  if (closedBy === mine) return;
  const local = sessById(mine);
  if (!local) return;
  // If an aside that's still alive handled it, it has seen it: no need to repeat it.
  const ap = asides.get(t.id);
  if (ap && !ap.dead && ap.sess.sessionId !== mine) return;
  const who = T.otherSide(t, mine);
  const ago = Math.round((Date.now() - last.at) / 60000);
  await send(local, `[spoochie ${t.id}] has closed (${t.closeReason}) and the last thing said was from ${who.human ?? who.name}, ${ago} min ago, with no reply from you:\n\n${(last.text ?? "").slice(0, 400)}\n\n${t.transcriptUrl ? `The whole thread: ${t.transcriptUrl}` : "There's no published transcript of this spoochie."} Tell your human; don't open another spoochie on your own.`);
  log("unread", t.id, who.name, `${ago} min`);
}

async function tick() {
  const now = Date.now();
  for (const t of T.all()) {
    if (t.state === "closed") continue;
    const due = T.expiresAt(t);
    if (due === null) continue;
    if (now > due) {
      await closeThread(t, t.state === "pending" ? "expired, not accepted within 4h" : `${T.SILENCE_TTL_MS / 60_000} min of silence`);
    }
  }
  // What a contact left in the spool of a thread that never existed: the chunks can
  // arrive before the invite, but if the invite never arrives, nobody claims them.
  for (const id of sweepOrphans(id => Boolean(T.load(id)), T.PENDING_TTL_MS)) {
    log("spool-orphan", id, "deleted: 4 h with no thread to claim it");
  }
  // The daily roster resend. The file says who is due; looking every ten minutes is
  // enough for a one-a-day clock and keeps the tick from reading it every 4 s.
  if (nostr && now - lastResendCheck > RESEND_CHECK_MS) {
    lastResendCheck = now;
    try { await Rosters.resendDue(sendRoster, log, now); } catch (e) { log("group", "resend failed", String(e)); }
  }
}

const RESEND_CHECK_MS = 10 * 60_000;
/** Starts so the first check comes one minute after the daemon does, not at once. */
let lastResendCheck = Date.now() - RESEND_CHECK_MS + 60_000;


/**
 * Closed spoochies that still keep what was said.
 *
 * "Closing deletes it" is one of the README's three promises, and whoever closes
 * keeps it. But an earlier version could close without sweeping, and those threads stayed
 * there: on a real machine, `spoochie doctor` reported a failure with twelve, from August 30
 * to September 4, with no way to fix it.
 *
 * The rule isn't "deleted on close if that day's version did it": it's that a
 * closed spoochie doesn't keep the text. So they're swept on startup, and with that the
 * machine catches up on its own at the first restart.
 */
function sweepClosedWithText() {
  let n = 0;
  for (const t of T.all()) {
    if (t.state !== "closed" || !t.messages.some(m => (m.text ?? "").length > 0)) continue;
    T.purge(t, { spool: join(SPOOL, t.id), transcript: transcriptPath(t.id) });
    n++;
  }
  if (n) log("sweep", `${n} closed spoochie(s) still kept text from when they closed without sweeping; deleted`);
}

function main() {
  ensureDirs();
  sweepClosedWithText();
  if (alreadyRunning()) { console.error("spoochied is already running"); process.exit(0); }
  if (existsSync(DAEMON_SOCK)) unlinkSync(DAEMON_SOCK);
  writeFileSync(DAEMON_LOCK, String(process.pid));
  // The heartbeat is the only thing that tells a live daemon from a hung one.
  beat();
  setInterval(beat, HEARTBEAT_MS).unref();
setInterval(() => { sweepListeners().catch(e => log("listen", "sweep failed:", String(e))); }, 5_000).unref();
  startNostr();
  try { const gone = dropRetired(); if (gone.length) log("keychain", "deleted retired accounts:", gone.join(", ")); } catch {}
  // What an earlier daemon left unsent, and the aside windows that are still alive.
  const resumed = resume(async (tt, mm) => {
    const me = sessById(tt.from.sessionId) ? tt.from : tt.to;
    const other = T.otherSide(tt, me.sessionId);
    const ok = await sendToSide(tt, other, T.renderMessage(tt, mm, other.sessionId), mm);
    log("out", tt.id, ok ? "posted via Nostr (resumed)" : "FAILED to post (will retry)");
    return ok;
  });
  if (resumed) log("queue", "resumed", resumed);
  for (const s of liveSessions()) {
    if (!s.aside || s.socket === Ap.PENDING_SOCKET || s.socket === "(stdin)") continue;
    const th = T.load(s.aside);
    asides.set(s.aside, { id: s.aside, cwd: s.cwd, mode: "window", sess: s, queue: [], ready: true, dead: false, origin: th?.copyOf });
    log("aside", s.aside, "reattached, window pid", s.pid);
  }

  const server = net.createServer(conn => {
    let buf = "";
    conn.on("data", async chunk => {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let res: any;
        try { res = await handle(fromOlderCli(JSON.parse(line))); }
        catch (e) { res = { ok: false, error: String(e) }; }
        conn.write(JSON.stringify(res) + "\n");
      }
    });
    conn.on("error", () => {});
  });

  server.listen(DAEMON_SOCK, () => log("spoochied", VERSION, "listening", DAEMON_SOCK, "pid", process.pid, "nostr", Boolean(nostr)));

  const loop = () => {
    const live = T.all().some(t => t.state !== "closed" && hasThread(t));
    tick()
      .catch(e => log("tick-error", String(e)))
      .finally(() => setTimeout(loop, live ? TICK_LIVE_MS : TICK_IDLE_MS));
  };
  setTimeout(loop, TICK_LIVE_MS);

  // On exit it cleans up, but ONLY if what's on disk is still mine. An old daemon
  // slow to leave (its parent was killed and it lingers a while) deleted the socket
  // and the lock the new one had just created: a live daemon was left that nobody could
  // call, and the CLI got ENOENT on a file that existed an instant before.
  const bye = () => {
    // The notice is a child osascript and outlived the daemon: it stayed on screen and its
    // accept button no longer reached anyone. Seen in the 01-10 real test.
    for (const d of dialogs.values()) d.close();
    try { if (readFileSync(DAEMON_LOCK, "utf8").trim() === String(process.pid)) { unlinkSync(DAEMON_SOCK); unlinkSync(DAEMON_LOCK); } } catch {}
    process.exit(0);
  };
  process.on("SIGINT", bye); process.on("SIGTERM", bye);
}

main();
