#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve as rpath } from "node:path";
import { userInfo } from "node:os";
import { DAEMON_SOCK, envVar } from "./paths.ts";
import { rpc, ensureDaemon } from "./rpc.ts";
import { git, autoContext } from "./context.ts";
import { register, liveSessions, unregister, type SessionRecord } from "./registry.ts";
import * as Cfg from "./config.ts";
import { overriddenNotice, commandProblem } from "./policy.ts";
import { MAX_MESSAGE, MAX_PATCH, transcriptUrlOf, isRemote } from "./threads.ts";
import { TRANSCRIPTS_DIR } from "./transcript.ts";


/**
 * What the opener has to do while it waits. Without being told, the opening Claude made
 * up its own wait: in the real test on 10-01 one ran a loop of 20 x `spoochie show` +
 * sleep 15 in the foreground, and Bea's answer, which the daemon put in its inbox in 8 s,
 * could not come in as a turn until the loop ended: 4 min 28 s late. Another ran it in
 * the background and took 27 s. The answer arrives on its own.
 */
const HOW_TO_WAIT = "Now end your turn. The answer will reach you on its own, as a new turn, as soon as the other person replies. Do not wait for it with `spoochie show`, sleep or loops: while a command of yours is running, it cannot come in.";

/** Who I am: the session whose inbox socket is the one exported to me. */
function whoAmI(): SessionRecord {
  // Inside an aside Claude the CLI knows itself by the spoochie it handles: the daemon
  // wrote the record when it launched it, and it has no socket.
  if (envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE")) {
    const sid = envVar("SPOOCHIE_ASIDE_SESSION", "SPOOCHIE_APARTE_SESION");
    const aside = liveSessions().find(s => sid ? s.sessionId === sid : s.aside === envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE"));
    if (aside) return aside;
    throw new Error(`this aside Claude (spoochie ${envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE")}) is no longer registered`);
  }
  const sock = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
  if (!sock) throw new Error("no CLAUDE_CODE_MESSAGING_SOCKET: this has to run inside a Claude Code session");
  const me = liveSessions().find(s => s.socket === sock);
  if (!me) throw new Error("this session is not registered; it needs spoochie's SessionStart hook (and a session restart)");
  return me;
}

/** Hands a URL to the system's opener (a mailto: lands in the mail client). With
 *  SPOOCHIE_OPEN_CMD set, that command gets it instead, so a test sees the URL and no
 *  mail window opens. */
function openUrl(url: string) {
  execFileSync(process.env.SPOOCHIE_OPEN_CMD ?? "open", [url], { stdio: ["ignore", "inherit", "pipe"] });
}

/** Flags are looked up only among the arguments, never inside a message's text: a body
 *  that mentions "--human" must not change who signs.
 *  Up to 0.9.10 several flags were Spanish (`--seguir`, `--vincular`...). Each lookup
 *  takes the English name first and then the old ones, which still work. */
const args = (a: string[], positional: number) => a.slice(positional);
const flagIndex = (a: string[], names: string[]) => { for (const n of names) { const i = a.indexOf(`--${n}`); if (i >= 0) return i; } return -1; };
const flag = (a: string[], ...names: string[]) => { const i = flagIndex(a, names); return i >= 0 ? a[i + 1] : undefined; };
const has = (a: string[], ...names: string[]) => flagIndex(a, names) >= 0;
const fileList = (a: string[]) => flag(a, "files")?.split(",").map(f => rpath(f.trim())).filter(Boolean);

/** Subcommands that had Spanish names up to 0.9.10. The old name still works: an aside
 *  started by an older daemon has `portero` and `centinela` written in its hooks. */
const OLD_COMMANDS: Record<string, string> = {
  portero: "gatekeeper", centinela: "sentinel", rotar: "rotate", olvidar: "forget",
  llavero: "keychain", auditoria: "audit", confiar: "trust",
  // New in 0.10 and never Spanish, but config.json stored groups as `grupos` up to 0.10,
  // so it is the name someone who read the config will try.
  grupo: "group",
};
/** Flag values. The Spanish ones are the spellings up to 0.9.10, and still work. */
const THREADS_VALUES: Record<string, "group" | "channel" | "dm"> = { group: "group", channel: "channel", dm: "dm", grupo: "group", canal: "channel" };
const LEVEL_VALUES: Record<string, "high" | "normal"> = { high: "high", normal: "normal", alto: "high" };

function out(r: any) {
  if (r?.ok === false) { console.error(`spoochie: ${r.error}`); if (r.candidates) for (const c of r.candidates) console.error(`  - ${c}`); process.exit(1); }
  console.log(JSON.stringify(r, null, 2));
}

const USAGE = `spoochie - a tunnel between Claude Code sessions of different people

  spoochie sessions                          live sessions on this machine
  spoochie open <target[,target2,...]> --subject "..." --body "..." [--files a,b] [--follow <id>]
      several targets: N 1:1 tunnels sharing a group id, not a many-person channel
      A second open to someone you already have a live spoochie with goes into that one;
      --new     opens a separate tunnel anyway.
      --follow  continues an earlier spoochie: inherits the subject and says which one it follows.
                What was said there was erased on close and does not come back.
      target: a local session name, or @person from your contacts for another machine
  spoochie mcp                               an MCP server on stdio, for an agent that is not Claude Code
                                             (Codex, Cursor...): it asks, and answers when no Claude Code session runs. docs/OTHER-AGENTS.md
  spoochie take <id>                         keep a spoochie when you have several sessions
  spoochie accept <id>                       RUN BY THE RECEIVING HUMAN, not their Claude
  spoochie say <id> "<text>" [--files a,b]
      --human  ONLY if you are transcribing your user's literal words.
               What you write yourself goes without the flag: it is signed as their Claude.
  spoochie say <id> --file <path|->      for long texts, without fighting the quotes
  spoochie patch <id> [--diff-file f | --from-git]
  spoochie branch <id> <branch-name>
  spoochie release <id> | discard <id>   RUN BY THE RECEIVING HUMAN: releases or drops what the guardian held
  spoochie close <id> [--reason "..."]  |  spoochie close --group <g..>
  spoochie list | show <id>
  spoochie search "<text>"               searches the spoochies on this machine
  spoochie transcript <id> [--url <artifact-url>]
  spoochie selftest                      tests the whole loop here, without needing anyone
  spoochie rotate [--yes]                changes your signing key and tells your contacts
  spoochie forget @sam [--reason "..."]  drops them from your contacts and closes their spoochies
  spoochie keychain [on|off]             your keys and the token, in the system keychain
  spoochie audit [--n 50]                who opened, who accepted, what was held and who released it
  spoochie doctor                        checks what has to be right to deliver,
                                         and audits what should no longer be on disk
  spoochie config [--human "Edu"] [--guardian on|off] [--transcript on|off] [--aside on|off] [--copy on|off] [--erase on|off] [--transport nostr|slack] [--threads group|channel|dm] [--channel C0..]
      --guardian-command '["/usr/local/bin/codex","exec","-"]'  the watcher's program instead of claude -p (default: back to claude -p)
  spoochie nostr [--relays wss://a,wss://b]      your Nostr key and your relays
  spoochie contacts [--forget-key <name>]        your contacts with their keys; forget one to re-invite
  spoochie contacts --level <name> high|normal   high trust: no "off the subject" notices
  spoochie contacts --bind <name|U0..> --npub <key>   their Nostr key by hand, when their join never arrived
  spoochie trust @sam --repo <repo> [--remove]  their spoochies about that repo come in without a dialog
  spoochie group create <name>                 a group: everyone in it is in everyone's contacts
  spoochie group list                          your groups, their members and admins
  spoochie group remove <name> @sam            admins only; the new list goes to every member
  spoochie group admin <name> @sam [--off]     admins add admins; only the owner removes one
  spoochie group owner <name> @sam             the owner hands the group to another admin
  spoochie group leave <name>                  drops the group here, and the contacts it brought
  spoochie --version
      aside: incoming spoochies are handled by a Claude of their own; your session only sees the notice
  spoochie take <id> --here | accept <id> --here   THIS session answers, without an aside Claude

  Bringing someone in, in one paste:
  spoochie invite [--name Sam] [--group <name>]   prints the invite to send by any channel
  spoochie invite --mail sam@example.com [--name Sam] [--group <name>]
                                         opens it in your mail client, ready to send
  spoochie invite --to <U0..> [--name Sam]   your own Slack bot DMs it, if you have one
      --group  admins only: once they join, everyone in the group is in their contacts
  spoochie join <string> [--user <U0..>] run by whoever is joining
      (paste the whole line, it cleans itself up; the string carries no token)

  Slack notices of your own, no token needed:
  spoochie slack webhook https://hooks.slack.com/...   your daemon posts there when a spoochie reaches you
  spoochie slack webhook --off

  Joining by hand, if you prefer the tokens one by one:
  spoochie slack setup --token xoxp-... --bot-token xoxb-...
  spoochie slack setup --token-file <path.json>     |   spoochie slack off
`;

async function main() {
  const [given, ...rest] = process.argv.slice(2);
  const cmd = OLD_COMMANDS[given] ?? given;
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { const { VERSION } = await import("./version.ts"); console.log(VERSION); return; }

  // As a compiled binary there is no `bun run daemon.ts`: the daemon is this same
  // executable with `daemon`. Importing it starts it.
  if (cmd === "daemon") { await import("./daemon.ts"); return; }

  // An agent that is not Claude Code (Codex, Cursor...) runs this as its MCP server.
  if (cmd === "mcp") { const { serve } = await import("./mcp.ts"); await serve(); return; }

  // The aside Claude's PreToolUse hook. Reads the event from stdin and answers with the
  // decision. It touches neither the daemon nor the registry: it is a pure function on
  // paper, and it has to answer even when everything else is broken, because if it does
  // not answer the tool runs.
  if (cmd === "gatekeeper") {
    const { gatekeeper } = await import("./gatekeeper.ts");
    const { cliCommand } = await import("./aside.ts");
    let input: unknown = null;
    try { input = JSON.parse(await new Response(Bun.stdin.stream()).text()); } catch {}
    console.log(JSON.stringify(gatekeeper(input, cliCommand())));
    return;
  }

  // The aside Claude's Stop hook: it must not go quiet without having answered through the tunnel.
  if (cmd === "sentinel") {
    const { sentinel } = await import("./sentinel.ts");
    let input: unknown = null;
    try { input = JSON.parse(await new Response(Bun.stdin.stream()).text()); } catch {}
    console.log(JSON.stringify(sentinel(input, envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE"), envVar("SPOOCHIE_ASIDE_SESSION", "SPOOCHIE_APARTE_SESION"))));
    return;
  }

  if (cmd === "register") {
    // From the hook, the event comes on stdin. Run by hand from a terminal nothing comes,
    // and reading stdin hung forever: the session's env already has the only thing
    // needed, so it is not even tried.
    const raw = process.stdin.isTTY ? "{}" : await new Response(Bun.stdin.stream()).text().catch(() => "{}");
    const ev = raw.trim() ? JSON.parse(raw) : {};
    const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
    const token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
    if (!socket || !token) { console.error("spoochie: this session has no inbox; not registering"); return; }
    const cwd: string = ev.cwd ?? process.cwd();
    // An aside Claude's window: replaces the provisional record the daemon left with one
    // that has a socket, and the daemon hands it what it was holding. It claims no
    // spoochies and does not touch launchd. What gets printed goes into its context.
    if (envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE")) {
      const id = envVar("SPOOCHIE_ASIDE", "SPOOCHIE_APARTE");
      register({
        sessionId: envVar("SPOOCHIE_ASIDE_SESSION", "SPOOCHIE_APARTE_SESION") ?? `aside-${id}`, name: `aside-${id}`, cwd, socket, token,
        pid: Number(socket.split("/").pop()!.replace(/\.sock$/, "")) || process.ppid, startedAt: Date.now(), aside: id,
      });
      console.log(`spoochie: this window is the aside Claude for spoochie ${id}. The first turn is arriving now through the tunnel.`);
      return;
    }
    const sessionId: string = ev.session_id ?? socket;
    register({
      sessionId,
      // The last characters, not the first: with ids like "sim-a" and "sim-b" the
      // prefix is identical and the name lost exactly what tells them apart.
      name: `${cwd.split("/").pop()}-${sessionId.replace(/[^a-zA-Z0-9]/g, "").slice(-4)}`,
      cwd, socket, token,
      // The socket's name is the PID of the claude process: /tmp/cc-socks/<pid>.sock
      // Checked on 2.1.251. An exact sign of life, without depending on the process tree.
      pid: Number(socket.split("/").pop()!.replace(/\.sock$/, "")) || process.ppid,
      startedAt: Date.now(),
    });
    // On macOS the daemon moves to launchd, which keeps it alive and starts it at boot.
    // It is done here, on every session start, because the plugin path changes with
    // every version and the plist has to follow it.
    try { const { installService, serviceName } = await import("./startup.ts"); const r = installService(); if (r !== "same" && r !== "no") console.error(`spoochie: daemon ${r} in ${serviceName()}`); } catch {}
    await ensureDaemon();
    try { await rpc({ op: "claim", sessionId }, 5000); } catch {}
    return;
  }

  if (cmd === "unregister") {
    const raw = await new Response(Bun.stdin.stream()).text().catch(() => "{}");
    const ev = raw.trim() ? JSON.parse(raw) : {};
    const sock = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
    const id = envVar("SPOOCHIE_ASIDE_SESSION", "SPOOCHIE_APARTE_SESION") ?? ev.session_id ?? liveSessions().find(s => s.socket === sock)?.sessionId;
    if (!id) return;
    try { await rpc({ op: "session-end", sessionId: id }, 5000); } catch {}
    unregister(id);
    return;
  }

  if (cmd === "config") {
    const c = Cfg.load();
    if (flag(rest, "human")) c.human = flag(rest, "human");
    if (flag(rest, "guardian")) c.guardian = flag(rest, "guardian") === "on";
    const command = flag(rest, "guardian-command");
    if (command === "default") delete c.guardianCommand;
    else if (command !== undefined) {
      let argv: unknown;
      try { argv = JSON.parse(command); } catch {}
      const why = commandProblem(argv);
      if (why) { console.error(`spoochie: --guardian-command takes a JSON list, the program first, e.g. '["/usr/local/bin/codex","exec","-"]', or "default" for claude -p. It ${why}.`); process.exit(2); }
      c.guardianCommand = argv as string[];
    }
    if (flag(rest, "transcript")) c.transcript = flag(rest, "transcript") === "on";
    if (flag(rest, "aside", "aparte")) c.aside = flag(rest, "aside", "aparte") === "on";
    if (flag(rest, "copy", "copia")) c.asideCopy = flag(rest, "copy", "copia") === "on";
    if (flag(rest, "erase", "borrar")) c.eraseOnClose = flag(rest, "erase", "borrar") === "on";
    if (flag(rest, "transport", "transporte")) {
      const v = flag(rest, "transport", "transporte");
      if (v !== "nostr" && v !== "slack") { console.error("spoochie: --transport nostr | slack"); process.exit(1); }
      c.transport = v;
    }
    const threads = flag(rest, "threads", "hilos");
    if (threads && c.slack) {
      const stored = THREADS_VALUES[threads];
      if (!stored) { console.error("spoochie: --threads group | channel | dm"); process.exit(1); }
      c.slack.threads = stored;
    }
    if (flag(rest, "channel", "canal") && c.slack) c.slack.channel = flag(rest, "channel", "canal");
    Cfg.save(c);
    const touched: ("guardian" | "transcript" | "aside" | "guardianCommand")[] = (["guardian", "transcript", "aside"] as const).filter(k => flag(rest, k, k === "aside" ? "aparte" : k));
    if (command !== undefined) touched.push("guardianCommand");
    const notice = overriddenNotice(touched);
    if (notice) console.error(notice);
    console.log(JSON.stringify({
      ...c,
      slack: c.slack ? {
        userId: c.slack.userId,
        threads: c.slack.threads ?? "group",
        channel: c.slack.channel,
        source: c.slack.tokenFile ? `${c.slack.tokenFile} (${c.slack.tokenKey})` : "token stored here",
        valid: Boolean(Cfg.slackToken(c)),
      } : undefined,
    }, null, 2));
    return;
  }

  // ── Joining in a single paste ─────────────────────────────────────────────
  //
  // Until 0.10 the easy road was `invite --to U…`: the bot DMed the newcomer. Only Edu
  // held the bot token, so only Edu could invite anyone. The invite is a line with no
  // secret in it, so it can go by any channel: printed to send yourself, or opened in
  // your own mail client with --mail. The Slack DM stays for whoever has a bot.
  if (cmd === "invite") {
    const c = Cfg.load();
    const { createInvite, inviteText, inviteData, inviteMailto, codeLine } = await import("./join.ts");
    // The code goes to stderr, apart from the text to send: `spoochie invite | pbcopy`
    // copies the line without it. A line alone let whoever read it first join as the
    // invited person (keys.ts), so the code must reach them by a different channel.
    const tellCode = (who: string | undefined, code: string, expires: string) => {
      console.error(`\n${codeLine(who, code)}`);
      console.error(`Tell it to ${who ?? "them"} by another channel (in person, a call, a different chat), never in the same message as the line.`);
      console.error(`Their join asks for it. Three wrong codes delete the invite, and it expires in ${expires}.`);
    };
    const { myKeys } = await import("./signing.ts");
    const N = await import("./nostr.ts");
    const nk = N.myKeys(c);
    Cfg.save(c);
    // The first invite is the one that creates the Nostr key, and this machine's daemon
    // started earlier, without it: unless told, it does not listen, and the newcomer's
    // hello stays on the relays. Measured in the real test: 4 minutes without Bea's key;
    // after the reload it came in within 1 s.
    if (existsSync(DAEMON_SOCK)) await rpc({ op: "slack-reload" }).catch(() => {});
    const self = { id: c.slack?.userId ?? `nostr:${nk.pk}`, name: c.human ?? userInfo().username, pk: myKeys(c).pub, np: nk.pk, r: N.myRelays(c) };
    const name = flag(rest, "name", "nombre");
    const to = flag(rest, "to");
    // `--to ana@example.com` used to ask Slack who that was. Now an address means mail.
    const mail = flag(rest, "mail") ?? (to?.includes("@") ? to : undefined);

    // Into a group: only an admin can, because only an admin's daemon can add the newcomer
    // to the list and sign it when their hello arrives.
    let group: { id: string; name: string } | undefined;
    const groupName = flag(rest, "group", "grupo");
    if (groupName) {
      const G = await import("./groups.ts");
      const g = G.byName(c, groupName);
      if (!g) { console.error(`you are not in a group called ${G.groupKey(groupName)} (spoochie group list)`); process.exit(1); return; }
      if (!g.admins.includes(nk.pk)) {
        const admins = g.members.filter(m => g.admins.includes(m.np)).map(m => m.name).join(", ");
        console.error(`only an admin of ${g.name} can invite to it. Ask ${admins}, or one of them can make you admin.`);
        process.exit(1); return;
      }
      group = { id: g.id, name: g.name };
    }

    const bot = Cfg.slackBotToken(c);
    if (to && !mail && (!bot || !c.slack?.userId)) {
      console.error(`--to ${to} sends the invite through your own Slack bot, and there is none set up here.`);
      console.error(`Leave --to out and send the line yourself, or use --mail <their address>.`);
      process.exit(1); return;
    }

    // With --to <Slack id>, your bot DMs them the invite with the steps inside.
    if (to && !mail && bot) {
      const { whoIs } = await import("./slack.ts");
      type SlackReply = import("./slack.ts").SlackReply;
      const team = await whoIs(bot);
      if (!team) { console.error("the bot token you have is not valid (auth.test)"); process.exit(1); return; }
      const api = (m: string, body: unknown): Promise<SlackReply> => fetch(`https://slack.com/api/${m}`, {
        method: "POST", headers: { authorization: `Bearer ${bot}`, "content-type": "application/json" }, body: JSON.stringify(body),
      }).then(r => r.json() as Promise<SlackReply>);
      let dest: { id: string; name: string } | null = Cfg.contact(c, to);
      if (!dest && /^[UW][A-Z0-9]{6,}$/.test(to)) {
        // Without users:read the name cannot come from Slack; the inviter supplies it with --name.
        const r = await api("users.info", { user: to });
        const real = name ?? (r.ok ? (r.user?.profile?.real_name ?? r.user?.name) : undefined);
        if (!real) { console.error(`the app cannot read ${to}'s name; tell me yourself:  spoochie invite --to ${to} --name Sam`); process.exit(1); return; }
        dest = { id: to, name: real };
      }
      if (!dest) {
        console.error(`I don't know who to send it to: pass their Slack id, --to U01234567 (it is on their profile, "Copy member ID"), or --mail <their address>.`);
        process.exit(1); return;
      }
      const { newInvite, inviteLifetimeText } = await import("./keys.ts");
      const { k, code } = newInvite(c, { ...dest, group: group?.id });
      Cfg.save(c);
      const blob = createInvite({ ...inviteData({ team: team.team, to: dest, me: self, k }), ...(group ? { g: group } : {}), c: 1 });
      const im = await api("conversations.open", { users: dest.id });
      if (!im.ok) { console.error(`cannot open the DM with ${dest.name}: ${im.error}`); process.exit(1); return; }
      const post = await api("chat.postMessage", { channel: im.channel.id, text: inviteText(blob, self.name, { group: group?.name, expires: inviteLifetimeText(group?.id) }) });
      if (!post.ok) { console.error(`could not send the DM: ${post.error}`); process.exit(1); return; }
      Cfg.addContact(c, dest); Cfg.save(c);
      console.log(`Sent to ${dest.name} by your bot's DM, with the steps inside. You can now write to @${Cfg.contactKey(dest.name)}.`);
      tellCode(dest.name, code, inviteLifetimeText(group?.id));
      return;
    }

    // Any other channel. The newcomer's id is `nostr:<their key>`, which their hello
    // brings; the name is the one you give here.
    const { newInvite, inviteLifetimeText } = await import("./keys.ts");
    const { k, code } = newInvite(c, { name, group: group?.id });
    Cfg.save(c);
    const blob = createInvite({ n: name, i: self, k, ...(group ? { g: group } : {}), c: 1 });
    const text = inviteText(blob, self.name, { group: group?.name, expires: inviteLifetimeText(group?.id) });
    const handle = name ? `@${Cfg.contactKey(name)}` : "them by the name their join brings";
    if (mail) {
      const url = inviteMailto(mail, self.name, text);
      if (!url) { console.error(`${mail} does not look like a mail address`); process.exit(2); return; }
      try { openUrl(url); }
      catch (e) {
        console.error(`could not open your mail client (${(e as Error).message}). Send this yourself:\n`);
        console.log(text);
        tellCode(name, code, inviteLifetimeText(group?.id));
        process.exit(1); return;
      }
      console.log(`Your mail client has the invite to ${mail} ready: check it and press send.`);
      console.log(`When they paste it, their key reaches you over Nostr and you can write to ${handle}.`);
      tellCode(name, code, inviteLifetimeText(group?.id));
      return;
    }
    console.log(text);
    console.log(`\n(Send this any way you like: mail, chat, a note. It has no password inside. When they paste it, their key reaches you over Nostr and you can write to ${handle}.)`);
    tellCode(name, code, inviteLifetimeText(group?.id));
    return;
  }

  if (cmd === "join") {
    const { cleanString, readInvite } = await import("./join.ts");
    // Everything pasted gets cleaned, not just rest[0]: the newcomer pastes the whole
    // line as it was sent, with "spoochie join" in front and Slack's quotes.
    const blob = cleanString(rest.join(" "));
    if (!blob) {
      console.error("I don't see any invite in what you pasted.");
      console.error("Ask whoever is bringing you in to run `spoochie invite` and send you the whole line.");
      process.exit(2); return;
    }
    const invite = readInvite(blob);
    if (!invite) { console.error("that string is not a spoochie invite"); process.exit(2); return; }

    // The verification code, said by the inviter apart from the line. Asked for before
    // anything is written: a join without it would store the inviter, start the daemon and
    // send a hello the inviter refuses, and the person would read "Done".
    const { codeArg } = await import("./join.ts");
    const code = codeArg(rest);
    if (code === null) { console.error("the code is the 6 digits the inviter told you, like --code 123456"); process.exit(2); return; }
    if (invite.c && !code) {
      const who = invite.i?.name ?? "whoever invited you";
      console.error(`This invite needs its verification code: 6 digits ${who} tells you separately (in person, a call, another chat). It is not in the line.`);
      console.error(`Ask ${who} for it and run the same join again with it at the end:  --code 123456`);
      process.exit(3); return;
    }

    // An invite from 0.9.7 or earlier made with --con-slack carried the bot token inside.
    // Here it is thrown away: accepting a whole team's credential because it came in a
    // pasted string is exactly what we stopped doing. It is said out loud, because the
    // sender has to know they handed it out and must rotate it.
    if (invite.carriedToken) {
      console.error(`Careful: that invite carries the team's Slack bot token. I did not store it.`);
      console.error(`Tell whoever sent it: that credential travelled through a DM and has to be rotated in the Slack app.`);
    }

    const c = Cfg.load();
    // Contact, name, optional Slack id and the pending group: join.ts, so a test can see it.
    const { applyInvite } = await import("./join.ts");
    const { userId } = applyInvite(c, invite, { user: flag(rest, "user"), name: flag(rest, "name", "nombre"), username: userInfo().username });
    const { myKeys } = await import("./signing.ts");
    const signing = myKeys(c);
    const N = await import("./nostr.ts");
    const nk = N.myKeys(c);
    Cfg.save(c);
    if (invite.i) console.log(`${invite.i.name} invited you: you can now write to @${Cfg.contactKey(invite.i.name)}.`);
    if (invite.g) console.log(`You are joining the group ${invite.g.name}. Its member list arrives from ${invite.i?.name ?? "the admin"} once your key reaches them; then everyone in it is in your contacts.`);
    // A Slack id is optional now. Said only when there is one, so nobody reads its
    // absence as a missing step.
    console.log(userId ? `Done${invite.t ? ` in ${invite.t}` : ""}, as ${userId} in Slack.` : `Done.`);
    console.log(`Your Nostr key: ${N.npub(nk.pk)} (relays: ${N.myRelays(c).join(", ")}).`);
    // The hello: the inviter gets my key over Nostr and can open encrypted spoochies to me.
    if (invite.i?.np) {
      const b = new N.NostrBridge(nk.sk, nk.pk, N.myRelays(c), { onMessage: async () => {}, onRemoteAccept: async () => {}, onClose: async () => {}, onHello: async () => {}, log: () => {} },
        process.env.SPOOCHIE_NOSTR_DIR ? N.filePool(process.env.SPOOCHIE_NOSTR_DIR) : undefined);
      const ok = await b.hello(invite.i.np, invite.i.r ?? [], c.human ?? userInfo().username, userId, invite.k, signing.pub, code);
      // Without `spk` the admin has no signing key to list for me, and I stay a direct
      // contact outside the group (rosters.ts). Probe on 2026-10-10: the hello carried only
      // name, relays and nonce.
      b.close();
      // A wrong code is refused on the inviter's side and nothing comes back over Nostr to
      // say so, so the way out is said here, while the person is still looking.
      if (ok && code) console.log(`Sent your key and the code to ${invite.i.name} over Nostr. If ${invite.i.name} says it never arrived, the code was probably wrong: run this join again with the right one (an invite takes 3 wrong codes, then it is gone).`);
      else console.log(ok ? `Sent your key to ${invite.i.name} over Nostr.` : `None of the relays ${invite.i.name} reads took your key just now (${(invite.i.r?.length ? invite.i.r : N.fallbackRelays()).map(u => u.replace(/^wss:\/\//, "")).join(", ")}): no network, or those relays are down. Paste the invite again in a few minutes. It stays good until it expires (30 days, 72 hours for a group).`);
    }
    try { const { installService } = await import("./startup.ts"); installService(); } catch {}
    await ensureDaemon();
    await rpc({ op: "slack-reload" }).catch(() => {});

    // The check lives in here on purpose: joining without knowing whether it delivers
    // is half a step, and half a step is the one nobody takes.
    console.log(`\nChecking that it really delivers...\n`);
    const { selftest } = await import("./selftest.ts");
    let failed = 0;
    for (const p of await selftest()) {
      if (!p.ok) failed++;
      console.log(`${p.ok ? "  ok " : "FAIL "}  ${p.what.padEnd(38)} ${p.detail}`);
    }
    console.log(failed ? `\n${failed} failures: spoochie is not ready.` : "\nAll good. spoochie delivers on this machine.");
    process.exit(failed ? 1 : 0);
  }

  if (cmd === "nostr") {
    const N = await import("./nostr.ts");
    const c = Cfg.load();
    const k = N.myKeys(c);
    const relays = flag(rest, "relays");
    if (relays) { c.nostr = { ...c.nostr, relays: relays.split(",").map(s => s.trim()).filter(s => /^wss?:\/\//.test(s)) }; }
    Cfg.save(c);
    const notice = relays ? overriddenNotice(["relays"]) : null;
    if (notice) console.error(notice);
    console.log(JSON.stringify({ npub: N.npub(k.pk), pk: k.pk, relays: N.myRelays(c), transport: c.transport ?? "nostr (if the other side has a key)" }, null, 2));
    return;
  }

  // The record of what people decided. Facts and names only: never the text of the
  // messages, because erase-on-close has to stay true.
  if (cmd === "audit") {
    const { read, FILE } = await import("./audit.ts");
    const n = Number(flag(rest, "n") ?? 50);
    const lines = read(n);
    if (!lines.length) { console.log(`(nothing recorded yet; the record lives in ${FILE})`); return; }
    for (const l of lines) {
      console.log(`${l.at.slice(0, 19).replace("T", " ")}  ${l.event.padEnd(15)} ${l.id.padEnd(8)} ${l.who.padEnd(14)} ${l.detail}`);
    }
    console.log(`\n${FILE} · not erased when a spoochie closes: these are facts, not conversation.`);
    return;
  }

  // Secrets go to the macOS keychain (see `keychain` below). By hand and reversible: an
  // automatic migration of someone's keys, if it goes wrong, locks them out of their
  // contacts with no way back.
  // Changing your signing key without the whole team having to re-invite you.
  if (cmd === "rotate") {
    const c = Cfg.load();
    const { newKeys, myKeys } = await import("./signing.ts");
    const old = myKeys(c);
    const bot = Cfg.slackBotToken(c);
    if (!bot || !c.slack?.userId) { console.error("the rotation is announced through the bot's DM, and there is no Slack set up here"); process.exit(1); return; }
    const contacts = Object.values(c.contacts ?? {}).filter(x => x.pk && !x.id.startsWith("nostr:"));
    if (!has(rest, "yes", "si")) {
      console.log(`You are about to change your signing key. ${contacts.length} contact(s) would be told, signed with the old key.`);
      console.log(`Each one checks it against the key of yours they already have and keeps the new one.`);
      console.log(`If your old key was stolen, the thief can sign that too: that is why the DM says so in plain text and tells them to ask.`);
      console.log(`\nWhen you are sure:  spoochie rotate --yes`);
      return;
    }
    const { SlackBridge } = await import("./slack.ts");
    const fresh = newKeys();
    const bridge = SlackBridge.fromConfig(async () => {}, async () => {}, async () => {}, async () => {}, async () => {});
    if (!bridge) { console.error("cannot open the Slack bridge"); process.exit(1); return; }
    let n = 0;
    for (const x of contacts) {
      const ok = await bridge.rotate(x.id, fresh.pub, old.priv, old.pub, c.human ?? "someone");
      if (ok) n++; else console.error(`could not notify ${x.name}`);
    }
    c.keys = fresh;
    Cfg.save(c);
    const { record } = await import("./audit.ts");
    record("key-pinned", "-", c.human ?? "this machine", `own rotation · notified ${n}/${contacts.length}`);
    console.log(`New key in place and announced to ${n} of ${contacts.length} contact(s).`);
    if (n < contacts.length) console.log(`Those who did not hear about it will have to run  spoochie contacts --forget-key ${c.human ?? ""}  and re-invite you.`);
    return;
  }

  // Dropping someone from your contacts: closes their spoochies and stops knowing them.
  if (cmd === "forget") {
    const who = (rest[0] ?? "").replace(/^@/, "");
    if (!who) { console.error('usage:  spoochie forget @sam [--reason "left the team"]'); process.exit(2); return; }
    const r = await rpc({ op: "forget", sessionId: (() => { try { return whoAmI().sessionId; } catch { return undefined; } })(), who, reason: flag(rest, "reason", "motivo") });
    if (r?.ok === false) { console.error(`spoochie: ${r.error}`); process.exit(1); return; }
    // `quien` and `cerrados` are what a daemon one version older answers with.
    const closed: string[] = r.closed ?? r.cerrados ?? [];
    console.log(`${r.who ?? r.quien} is no longer in your contacts${closed.length ? `, and ${closed.length} spoochie(s) were closed: ${closed.join(", ")}` : ""}.`);
    console.log(`Whatever they send from now on is dropped: an envelope from an id that is not in the contacts does not get in.`);
    console.log(`With no server there is no team-wide revocation: each machine drops whoever it wants from its own.`);
    return;
  }

  if (cmd === "keychain") {
    const L = await import("./keychain.ts");
    const c = Cfg.load();
    const action = rest[0];
    if (!L.available()) { console.error("no system keychain here: macOS needs the `security` command, Linux needs `secret-tool` (libsecret-tools) and a running Secret Service such as GNOME Keyring"); process.exit(1); return; }
    if (action === "on") {
      const moved = Cfg.toKeychain(c);
      Cfg.save(c);
      console.log(moved.length ? `To the keychain: ${moved.join(", ")}. config.json keeps "${L.MARKER}" in their place.` : "There was nothing to move.");
      return;
    }
    if (action === "off") {
      const back = Cfg.fromKeychain(c);
      Cfg.save(c);
      console.log(back.length ? `Back in config.json: ${back.join(", ")}. They are in plain text again, at 0600.` : "There was nothing of spoochie's in the keychain.");
      return;
    }
    const status = Object.entries(L.ACCOUNTS).map(([k, account]) => `${k.padEnd(6)} ${L.read(account) ? "in the keychain" : "in config.json"}`);
    console.log(status.join("\n"));
    console.log(`\nspoochie keychain on   moves them to ${L.backendName()}`);
    console.log(`spoochie keychain off  puts them back in config.json`);
    return;
  }

  // Groups (groups.ts): how people who never invited each other become contacts. Every
  // change is made and signed here, then handed to the daemon to send, because the
  // daemon is what holds the relays open. None of these starts the daemon: a list that
  // cannot go out now goes out with the daemon's daily resend.
  if (cmd === "group") {
    const G = await import("./groups.ts");
    const c = Cfg.load();
    const { myKeys } = await import("./signing.ts");
    const N = await import("./nostr.ts");
    const keys = myKeys(c), nk = N.myKeys(c);
    const me = { np: nk.pk, pk: keys.pub, priv: keys.priv, name: c.human ?? userInfo().username, r: N.myRelays(c) };
    const [sub, gname, who] = rest;
    const usage = () => {
      console.error("usage:  spoochie group create <name> | list | remove <name> @person | admin <name> @person [--off] | owner <name> @person | leave <name>");
      process.exit(2);
    };
    const groupOf = (n: string | undefined) => {
      const g = n ? G.byName(c, n) : null;
      if (!g) { console.error(`you are not in a group called ${G.groupKey(n ?? "") || "that"} (spoochie group list)`); process.exit(1); }
      return g!;
    };
    // @person is a contact (every member is one) or, failing that, a member's name.
    const personIn = (g: import("./groups.ts").Roster, n: string | undefined) => {
      const k = Cfg.contactKey((n ?? "").replace(/^@/, ""));
      const np = (Cfg.contact(c, k) as { npub?: string } | null)?.npub ?? g.members.find(m => Cfg.contactKey(m.name) === k)?.np;
      const m = g.members.find(x => x.np === np);
      if (!k || !m) { console.error(`nobody called @${k || "?"} is in ${g.name}`); process.exit(1); }
      return m!;
    };
    const send = async (after: import("./groups.ts").Roster, before: import("./groups.ts").Roster) => {
      const to = G.recipients(after, before, me.np).map(m => ({ np: m.np, r: m.r }));
      if (!to.length) return;
      const later = `it goes out when the daemon is running, which resends each group's list to every member once a day.`;
      if (!existsSync(DAEMON_SOCK)) { console.log(`The daemon is not running: ${later}`); return; }
      const r = await rpc({ op: "group-send", gid: after.id, to }, 15_000).catch(() => null);
      if (!r?.ok) console.log(`The daemon did not take the list (${r?.error ?? "no answer"}): ${later}`);
      else if (r.sent < to.length) console.log(`Sent to ${r.sent} of ${to.length}; the rest get it with the daily resend.`);
      else console.log(`Sent the new list to ${r.sent} ${r.sent === 1 ? "person" : "people"}.`);
    };

    if (sub === "create") {
      if (!gname) usage();
      const r = G.create(c, gname!, me);
      if (!r.ok) { console.error(r.error); process.exit(1); return; }
      Cfg.save(c);
      console.log(`Group ${r.roster.name} created, with you as its owner: only you can remove or demote an admin.`);
      console.log(`Bring people in:  spoochie invite --group ${r.roster.name} --name Sam [--mail sam@example.com]`);
      return;
    }
    if (sub === "list" || !sub) {
      const groups = Object.values(c.groups ?? {});
      for (const g of groups) {
        console.log(`${g.name}  v${g.v}  ${g.members.length} member${g.members.length === 1 ? "" : "s"}`);
        for (const m of g.members) {
          const tags = [m.np === me.np ? "you" : null, g.admins.includes(m.np) ? "admin" : null, g.owner === m.np ? "owner" : null].filter(Boolean).join(", ");
          console.log(`  ${m.name}${tags ? ` (${tags})` : ""}`);
        }
      }
      for (const p of Object.values(c.pendingGroups ?? {})) {
        const admin = (Cfg.contactByNpub(c, p.admin)?.name) ?? `${p.admin.slice(0, 8)}...`;
        console.log(`${p.name}  waiting for its member list from ${admin}`);
      }
      if (!groups.length && !Object.keys(c.pendingGroups ?? {}).length) console.log("(no groups. Make one with  spoochie group create <name>)");
      return;
    }
    if (sub === "remove" || sub === "admin") {
      const g = groupOf(gname);
      const m = personIn(g, who);
      if (sub === "remove" && m.np === me.np) { console.error(`to leave ${g.name} yourself:  spoochie group leave ${g.name}`); process.exit(1); return; }
      const off = has(rest, "off");
      const r = G.change(c, g.id, me, sub === "remove" ? G.removeMember(m.np) : G.setAdmin(m.np, !off));
      if (!r.ok) { console.error(r.error); process.exit(1); return; }
      Cfg.save(c);
      console.log(sub === "remove"
        ? `${m.name} is out of ${g.name} (v${r.roster.v}).`
        : `${m.name} is ${off ? "no longer an" : "now an"} admin of ${g.name} (v${r.roster.v}).`);
      await send(r.roster, r.before);
      return;
    }
    if (sub === "owner") {
      const g = groupOf(gname);
      const m = personIn(g, who);
      const r = G.change(c, g.id, me, G.setOwner(m.np));
      if (!r.ok) { console.error(r.error); process.exit(1); return; }
      Cfg.save(c);
      console.log(`${m.name} now owns ${g.name} (v${r.roster.v}). You stay an admin, one ${m.name} can demote.`);
      await send(r.roster, r.before);
      return;
    }
    if (sub === "leave") {
      const g = groupOf(gname);
      // A group whose only admin left can never change again: nobody can add or remove.
      if (g.admins.length === 1 && g.admins[0] === me.np && g.members.length > 1 && !has(rest, "yes")) {
        console.error(`You are the only admin of ${g.name}: after you leave, nobody can add or remove anyone.`);
        console.error(`Name another one first (spoochie group admin ${g.name} @person), or leave anyway:  spoochie group leave ${g.name} --yes`);
        process.exit(1); return;
      }
      // The list keeps naming me owner after I leave, and nobody else can demote an admin.
      if (g.owner === me.np && g.members.length > 1 && !has(rest, "yes")) {
        console.error(`You own ${g.name}: after you leave, nobody can remove or demote an admin.`);
        console.error(`Hand it to another admin first (spoochie group owner ${g.name} @person), or leave anyway:  spoochie group leave ${g.name} --yes`);
        process.exit(1); return;
      }
      const gone = G.leave(c, g.id, me.np);
      Cfg.save(c);
      console.log(`You left ${g.name}. Only this machine knows: its admins still list you until one of them removes you.`);
      console.log(gone.length
        ? `No longer contacts (you only knew them through ${g.name}): ${gone.join(", ")}.`
        : `Everyone in it is still a contact: you know them directly or through another group.`);
      return;
    }
    usage();
    return;
  }

  if (cmd === "contacts") {
    const c = Cfg.load();
    // The way out when a join never arrives: a hello from a 0.9.8 without the nonce, or
    // one lost on the way. The person pastes the key, since they are the one who can
    // have checked it with the other side; `spoochie doctor` shows the one that arrived.
    const bind = flag(rest, "bind", "vincular");
    if (bind) {
      const N = await import("./nostr.ts");
      const { bindKey } = await import("./keys.ts");
      const Strangers = await import("./strangers.ts");
      const who = Cfg.contact(c, bind.replace(/^@/, "")) ?? Cfg.contactById(c, bind);
      if (!who) { console.error(`I have nobody called ${bind} in the contacts: invite them first (spoochie invite --to <their id>)`); process.exit(1); return; }
      const pk = N.pkOf(flag(rest, "npub") ?? "");
      if (!pk) { console.error(`their key is missing: --npub npub1... or the 64 hex characters (spoochie doctor shows the one that arrived)`); process.exit(1); return; }
      const v = bindKey(c, { id: who.id, name: who.name, npub: pk, relays: N.fallbackRelays() });
      if (v === "conflict") { console.error(`not binding it: either ${who.name} already has another key, or that key belongs to another contact. If it has to change: spoochie contacts --forget-key ${Cfg.contactKey(who.name)}`); process.exit(1); return; }
      // Their invite is no longer needed: leaving it alive leaves a nonce that lets keys in.
      for (const [k, inv] of Object.entries(c.invites ?? {})) if (inv.id === who.id) delete c.invites![k];
      Cfg.save(c);
      Strangers.forget(pk);
      console.log(`${v === "same" ? "Already had it" : "Bound"}: ${who.name} is the key ${pk.slice(0, 8)}...${pk.slice(-4)}. If you have not done so, check with ${who.name} that their \`spoochie nostr\` shows that same one.`);
      return;
    }
    const forget = flag(rest, "forget-key", "olvidar-clave");
    if (forget) {
      const k = Cfg.contactKey(forget);
      const x = Cfg.own(c.contacts, k);
      if (!x) { console.error(`I have nobody called @${k}`); process.exit(1); return; }
      delete x.npub; delete x.relays;
      Cfg.save(c);
      console.log(`Forgot ${x.name}'s Nostr key. With ${x.name} it goes over Slack until you invite them again (spoochie invite --to ${x.id}).`);
      return;
    }
    const Trust = await import("./trust.ts");
    const levelOf = flag(rest, "level", "nivel");
    if (levelOf) {
      const given = rest[flagIndex(rest, ["level", "nivel"]) + 2];
      const level = LEVEL_VALUES[given];
      if (!level) { console.error("the level is `high` or `normal`:  spoochie contacts --level <name> high"); process.exit(2); return; }
      const r = Trust.setLevel(c, levelOf, level);
      if (!r.ok) { console.error(r.error); process.exit(1); return; }
      Cfg.save(c);
      console.log(level === "high"
        ? `${levelOf} now has high trust: their off-subject messages no longer notify you in the thread. Anything that asks for action is still held the same way; that does not depend on trust.`
        : `${levelOf} is back to normal trust.`);
      return;
    }
    const groupsOf = (ids?: string[]) => (ids ?? []).map(g => Cfg.own(c.groups, g)?.name).filter(Boolean).join(",");
    for (const [k, x] of Object.entries(c.contacts ?? {})) {
      const extra = [
        // When they were last heard from. It does not say whether they are here now, it
        // says when they were: the closest thing to "presence" without inventing a poll.
        x.lastSeen ? `seen ${Trust.ago(x.lastSeen)}` : null,
        x.level === "high" ? "trust:high" : null,
        x.auto?.length ? `auto-accepted: ${x.auto.join(",")}` : null,
        // How you know them: a group they came through. A group no longer held here shows
        // nothing rather than an id nobody can type.
        groupsOf(x.groups) ? `groups: ${groupsOf(x.groups)}` : null,
      ].filter(Boolean).join("  ");
      console.log(`@${k.padEnd(14)} ${x.name.padEnd(16)} ${x.id.padEnd(12)} signature:${x.pk ? "pinned" : "no    "}  nostr:${x.npub ? `${x.npub.slice(0, 12)}... (${(x.relays ?? []).length} relays)` : "no key"}${extra ? "  " + extra : ""}`);
    }
    const pending = Object.entries(c.invites ?? {});
    if (pending.length) console.log(`\n${pending.length} unredeemed invite${pending.length === 1 ? "" : "s"}: ${pending.map(([, v]) => v.name ?? v.id ?? "?").join(", ")}`);
    return;
  }

  // Permanent, scoped consent. Per person AND per repo: a bare "I trust Sam" would be a
  // master key to every machine you work on.
  if (cmd === "trust") {
    const c = Cfg.load();
    const who = (rest[0] ?? "").replace(/^@/, "");
    const repo = flag(rest, "repo");
    if (!who || !repo) {
      console.error("usage:  spoochie trust @sam --repo <repo-name> [--remove]");
      console.error("That person's spoochies about that repo will come in without showing you the dialog.");
      console.error("Anything that asks for action is still held the same way: trust does not open that door.");
      process.exit(2); return;
    }
    const { trust } = await import("./trust.ts");
    const r = trust(c, who, repo, has(rest, "remove", "quitar"));
    if (!r.ok) { console.error(r.error); process.exit(1); return; }
    Cfg.save(c);
    console.log(r.repos.length
      ? `${who}'s spoochies about ${r.repos.join(", ")} come in without asking you. Each one says so in the thread when it happens.`
      : `${who} goes back through the dialog in every repo.`);
    return;
  }

  if (cmd === "slack") {
    const c = Cfg.load();
    if (rest[0] === "off") { delete c.slack; Cfg.save(c); console.log("Slack turned off"); }
    // Your own incoming webhook: your daemon posts a line there when a spoochie reaches
    // you. No token, no bot, nobody else's credential; Slack gives one per person from
    // the "Incoming Webhooks" app.
    else if (rest[0] === "webhook") {
      if (has(rest, "off")) {
        delete c.notices?.slackWebhook;
        { const L = await import("./keychain.ts"); L.remove(L.ACCOUNTS.webhook); }
        Cfg.save(c);
        console.log("No more Slack notices from your daemon. The macOS notice stays.");
        return;
      }
      const url = rest[1];
      if (!url || !/^https:\/\/hooks\.slack\.com\/[^\s]+$/.test(url)) {
        console.error("usage:  spoochie slack webhook https://hooks.slack.com/services/...   |   spoochie slack webhook --off");
        console.error("It is the URL of an incoming webhook of your own (Slack: Apps > Incoming Webhooks > Add to Slack, pick your DM or a channel).");
        process.exit(2); return;
      }
      c.notices = { ...c.notices, slackWebhook: url };
      // To the keychain only if you already keep your keys there (`spoochie keychain on`,
      // which is opt-in): the URL is a credential, whoever has it posts in your Slack.
      // Otherwise it sits in config.json at 0600 like the rest, and `keychain on` moves it.
      const L = await import("./keychain.ts");
      const kept = L.available() && Boolean(L.read(L.ACCOUNTS.signing)) && L.store(L.ACCOUNTS.webhook, url);
      Cfg.save(c);
      if (kept) console.log(`The webhook URL is in ${L.backendName()}; config.json keeps a marker.`);
      console.log(`When a spoochie reaches you, your daemon posts a line there too: who, the subject, and to answer in the notice on your Mac.`);
    }
    else if (rest[0] === "setup") {
      const tokenFile = flag(rest, "token-file");
      const tokenKey = flag(rest, "token-key") ?? "userToken";
      const botTokenKey = flag(rest, "bot-token-key") ?? "botToken";
      let token = flag(rest, "token");
      let botToken = flag(rest, "bot-token");
      if (tokenFile) {
        try {
          const j = JSON.parse(readFileSync(rpath(tokenFile), "utf8"));
          token = j[tokenKey]; botToken = j[botTokenKey];
        } catch { console.error(`cannot read ${tokenFile}`); process.exit(1); }
        if (!token) { console.error(`${tokenFile} has no "${tokenKey}" key`); process.exit(1); }
      }
      if (!token || !botToken) {
        console.error("spoochie needs two tokens from the same Slack app:");
        console.error("  --token xoxp-...      yours, a user token. Only used to look people up.");
        console.error("  --bot-token xoxb-...  the app's. Posts and reads the threads.");
        console.error("Or both from a file:  --token-file <path.json>");
        process.exit(2);
      }
      // Both are checked before saving anything: a setup that says "done" and then does
      // not deliver is worse than one that fails here.
      const { whoIs } = await import("./slack.ts");
      const me = await whoIs(token);
      if (!me) { console.error("the user token is not valid: Slack won't tell me who you are (auth.test)"); process.exit(1); }
      const bot = await whoIs(botToken);
      if (!bot) { console.error("the bot token is not valid (auth.test)"); process.exit(1); }
      const user = flag(rest, "user") ?? me.userId;
      console.log(`You are ${me.user} in ${me.team} (${user}), and the bot is ${bot.user}`);
      if (!c.human) c.human = me.user;
      c.slack = tokenFile
        ? { tokenFile: rpath(tokenFile), tokenKey, botTokenKey, userId: user, pollMs: 20_000 }
        : { userToken: token, botToken, userId: user, pollMs: 20_000 };
      Cfg.save(c);
      await ensureDaemon();
      out(await rpc({ op: "slack-reload" }));
    } else console.log(USAGE);
    return;
  }

  await ensureDaemon();

  switch (cmd) {
    case "sessions": {
      const r = await rpc({ op: "sessions" });
      for (const s of r.sessions) console.log(`${s.name.padEnd(24)} ${s.cwd}`);
      break;
    }
    case "open": {
      const me = whoAmI();
      const [to] = rest;
      const subject = flag(rest, "subject"), body = flag(rest, "body");
      if (!to || !subject || !body) { console.error("missing arguments\n" + USAGE); process.exit(2); }
      // The same question to several people: `spoochie open @sam,@ana --subject ...`.
      // They are N real 1:1 tunnels, each with its own dialog and consent; what they
      // share is a group id, so the answers arrive together and can be closed at once.
      // There is no "many-person channel": that would make each person see what the
      // others say, and nobody agreed to that.
      const targets = to.split(",").map(x => x.trim()).filter(Boolean);
      if (targets.length > 1) {
        const group = `g${Date.now().toString(36)}`;
        const opened: string[] = [];
        for (const d of targets) {
          const r = await rpc({ op: "open", sessionId: me.sessionId, to: d, subject, body, files: fileList(rest), context: autoContext(me.cwd), group });
          if (r?.ok) { opened.push(`${r.id} -> ${d}`); }
          else console.error(`${d}: ${r?.error ?? "could not open"}`);
        }
        if (!opened.length) process.exit(1);
        console.log(JSON.stringify({ ok: true, group, opened }, null, 2));
        console.log(`\nThese are ${opened.length} 1:1 tunnels, not a channel: each person sees only their own and accepts on their own.`);
        console.log(`Answers reach you tagged with the group. To close them all:  spoochie close --group ${group}`);
        break;
      }
      const r = await rpc({ op: "open", sessionId: me.sessionId, to, subject, body, files: fileList(rest), context: autoContext(me.cwd), follow: flag(rest, "follow", "seguir"), fresh: has(rest, "new") });
      out(r);
      if (r?.reused) {
        console.log(`\nYou already had spoochie ${r.id} open with ${r.to}: the question went there, with no new tunnel on their side.`);
        console.log(HOW_TO_WAIT);
        break;
      }
      // The daemon builds the HTML but cannot publish it: Artifact is a tool of the
      // Claude session, not of a standalone process. So it is asked for here, because
      // otherwise the transcript stays on disk and nobody sees the link.
      if (r?.ok && Cfg.settings().transcript) {
        console.log(`\nNEXT STEP, do it now: publish ${join(TRANSCRIPTS_DIR, `${r.id}.html`)} with the Artifact tool`);
        console.log(`and then register the URL so it shows up in the Slack thread:`);
        console.log(`  spoochie transcript ${r.id} --url <url>`);
      }
      if (r?.ok) console.log(`\n${HOW_TO_WAIT}`);
      break;
    }
    case "take":
    case "accept": {
      let sessionId: string | undefined;
      try { sessionId = whoAmI().sessionId; } catch (e) { if (cmd === "take") throw e; }
      if (!sessionId) {
        // Outside Claude Code: the person of an agent connected through spoochie mcp. The
        // agent can run this command too, so the yes comes through a window the person
        // clicks, or the id typed again (dialog.ts confirmByPerson).
        const g = await rpc({ op: "get", id: rest[0] });
        if (!g?.ok) out(g);
        const t = g.thread;
        if (!t.to?.agent) { console.error(`spoochie: ${t.id} is for a Claude Code session: accept it on the notice or in that session.`); process.exit(1); }
        const from = isRemote(t.from.sessionId) ? t.from : t.to;
        const text = `${from.human ?? from.name} wants your agent ${t.to.name} to answer "${t.subject}".\n\n“${String(t.messages?.[0]?.text ?? "").slice(0, 400)}”\n\nYour agent answers in its own session, with the permissions you gave it.`;
        const { confirmByPerson, AGENT_ACCEPT_BUTTONS } = await import("./dialog.ts");
        const typed = async () => {
          if (!process.stdin.isTTY) return null;
          process.stdout.write(`${text}\nType the id again to let it in: `);
          const a = await new Promise<string>(r => process.stdin.once("data", d => r(d.toString().trim())));
          process.stdin.pause();
          return a;
        };
        if (!await confirmByPerson(text, typed, t.id, AGENT_ACCEPT_BUTTONS)) { console.error("spoochie: not accepted. Run this yourself to let it in."); process.exit(1); }
        sessionId = t.to.sessionId;
      }
      const r = await rpc({ op: cmd, sessionId, id: rest[0], by: Cfg.load().human, here: has(rest, "here", "aqui") });
      out(r);
      // `aparte` and `ventana` are what a daemon one version older answers with.
      const aside = r?.aside ?? r?.aparte, inWindow = r?.window ?? r?.ventana;
      if (r?.ok && r.agent) console.log(`Your agent ${r.agent} has the question now, and answers in its own session.`);
      if (r?.ok && aside) {
        console.log(inWindow
          ? `An aside Claude handles it in a NEW terminal WINDOW, in ${aside}. Nothing more from this spoochie reaches this session: do nothing, carry on with your work.`
          : `An aside Claude handles it in the background in ${aside}. Nothing more from this spoochie reaches this session. It shows in Slack and with  spoochie show ${rest[0]}.`);
      }
      break;
    }
    case "say": {
      const me = whoAmI();
      const id = rest[0];
      const f = flag(rest, "file");
      // The text is the first argument that is not a flag. It used to be plain rest[1],
      // and a `say <id> --human` with no text sent "--human" as the message.
      const text = f
        ? (f === "-" ? await new Response(Bun.stdin.stream()).text() : readFileSync(rpath(f), "utf8"))
        : rest.slice(1).find(a => !a.startsWith("--"));
      if (!id || !text?.trim()) { console.error("the message text is missing\n" + USAGE); process.exit(2); }
      if (text.length > MAX_MESSAGE) { console.error(`the message is over ${MAX_MESSAGE} characters (${text.length}). Cut it yourself or send a patch.`); process.exit(2); }
      const r = await rpc({ op: "say", sessionId: me.sessionId, id, text, files: fileList(rest), author: has(args(rest, 2), "human") ? "human" : "claude" });
      out(r);
      // Over Nostr there is no Slack thread: the aside of a Nostr spoochie read "go out to
      // Slack" and told its person the message had gone somewhere it never goes.
      // A daemon one version older answers `transporte`, and "publicado", "encolado", "retenido".
      const where = (r?.transport ?? r?.transporte) === "nostr" ? "over Nostr" : "to Slack";
      const delivered = ({ publicado: "published", encolado: "queued", retenido: "held" } as Record<string, string>)[r?.delivered] ?? r?.delivered;
      if (delivered === "published") console.log(`Sent ${where === "to Slack" ? "in the Slack thread" : "over Nostr, encrypted"}. The other side's answer will reach you here as one more turn; there is nothing to do.`);
      else if (delivered === "queued") console.log(`Queued: it goes out ${where} in a few seconds. If it failed, I would tell you right here. Don't treat it as stuck.`);
      else if (delivered === "held") console.log("Held by the other side's guardian until their person releases it.");
      break;
    }
    case "patch": {
      const me = whoAmI();
      const id = rest[0];
      const f = flag(rest, "diff-file");
      const diff = f ? readFileSync(rpath(f), "utf8") : git(me.cwd, ["diff", "HEAD"]);
      if (!diff?.trim()) { console.error("there is no diff to send"); process.exit(2); }
      // Over Slack a patch bigger than this arrived cut, with a "continues in the
      // transcript" the other side cannot apply. Better to say so here.
      if (diff.length > MAX_PATCH) {
        console.error(`the patch is ${diff.length} characters and the tunnel fits ${MAX_PATCH}.`);
        console.error(`Push the branch and send it:  spoochie branch ${id ?? "<id>"} <branch>`);
        process.exit(2);
      }
      out(await rpc({ op: "say", sessionId: me.sessionId, id, text: diff, kind: "patch" }));
      break;
    }
    case "branch":
      out(await rpc({ op: "say", sessionId: whoAmI().sessionId, id: rest[0], text: rest[1], kind: "branch" }));
      break;
    case "release":
    case "discard": {
      // From the Claude Code session that received it, as always. Outside one, it is the
      // person of an agent that is not Claude Code (spoochie mcp), in a plain terminal.
      let sessionId: string | undefined;
      try { sessionId = whoAmI().sessionId; } catch {}
      if (!sessionId && cmd === "release") {
        // That agent can run shell commands too, and the message was held from it. So the
        // yes comes from the person, through a system window (dialog.ts confirmRelease).
        // Discarding takes nothing: the worst it does is lose a message.
        const g = await rpc({ op: "get", id: rest[0] });
        if (!g?.ok) out(g);
        const t = g.thread;
        const held = (t.messages ?? []).filter((m: any) => m.hold === "held");
        if (!held.length) { console.log(`spoochie: nothing is held in ${t.id}`); break; }
        const peer = isRemote(t.from.sessionId) ? t.from : t.to;
        const text = `Release ${held.length} message(s) from ${peer.human ?? peer.name} in "${t.subject}"?\n\nThe watcher held it: ${held.map((m: any) => m.danger ?? "no reason given").join("; ")}\n\nReleasing hands it to your agent as it is.`;
        const { confirmRelease } = await import("./dialog.ts");
        const typed = async () => {
          if (!process.stdin.isTTY) return null;
          process.stdout.write(`${text}\nType the id again to release: `);
          const a = await new Promise<string>(r => process.stdin.once("data", d => r(d.toString().trim())));
          process.stdin.pause();
          return a;
        };
        if (!await confirmRelease(text, typed, t.id)) { console.error("spoochie: not released. It stays held; run this yourself to release it."); process.exit(1); }
      }
      out(await rpc({ op: cmd, sessionId, id: rest[0] }));
      break;
    }
    case "close": {
      const group = flag(rest, "group", "grupo");
      if (group) {
        const r = await rpc({ op: "close-group", sessionId: whoAmI().sessionId, group, reason: flag(rest, "reason") });
        out(r);
        break;
      }
      out(await rpc({ op: "close", sessionId: whoAmI().sessionId, id: rest[0], reason: flag(rest, "reason") }));
      break;
    }
    case "list": {
      let sessionId: string | undefined;
      try { sessionId = whoAmI().sessionId; } catch {}
      const r = await rpc({ op: "list", sessionId });
      if (!r.threads.length) { console.log("(no spoochies)"); break; }
      for (const t of r.threads)
        console.log(`${t.id}  ${t.state.padEnd(8)} ${t.from} -> ${t.to}  "${t.subject}"  (${t.messages} msg, expires in ${t.expiresInSec}s)${t.transcript ? `  ${t.transcript}` : ""}`);
      break;
    }
    case "selftest": {
      const { selftest } = await import("./selftest.ts");
      console.log("Testing the whole loop on this machine, without touching Slack or your state.\n");
      let failed = 0;
      for (const p of await selftest()) {
        if (!p.ok) failed++;
        console.log(`${p.ok ? "  ok " : "FAIL "}  ${p.what.padEnd(38)} ${p.detail}`);
      }
      console.log(failed ? `\n${failed} failures: spoochie is not ready.` : "\nAll good. spoochie delivers on this machine.");
      if (failed) process.exit(1);
      break;
    }
    case "doctor": {
      const { check } = await import("./doctor.ts");
      let failed = 0;
      for (const c of await check()) {
        const mark = c.ok === true ? "  ok " : c.ok === "warn" ? " note" : "FAIL ";
        if (c.ok === false) failed++;
        console.log(`${mark}  ${c.what.padEnd(26)} ${c.detail}`);
      }
      if (failed) process.exit(1);
      break;
    }
    case "search": {
      const q = rest.join(" ");
      if (!q) { console.error("search for what?\n" + USAGE); process.exit(2); }
      const r = await rpc({ op: "search", q });
      if (!r.hits.length) { console.log(`(nothing with "${q}")`); break; }
      // A daemon one version older answers with the 0.10 field names, and `where` in Spanish.
      const OLD_WHERE: Record<string, string> = { asunto: "subject", mensaje: "message", rama: "branch" };
      for (const h of r.hits) {
        const where = h.where ?? OLD_WHERE[h.donde] ?? h.donde, branch = h.branch ?? h.rama, snippet = h.snippet ?? h.extracto;
        console.log(`${h.id}  ${h.when ?? h.cuando}  ${h.state.padEnd(7)} ${h.with ?? h.con}`);
        console.log(`      "${h.subject}"${branch ? `  [${branch}]` : ""}  (matches in the ${where})`);
        if (snippet) console.log(`      ${snippet}`);
        if (h.transcript) console.log(`      ${h.transcript}`);
      }
      break;
    }
    case "show":
      out(await rpc({ op: "get", id: rest[0] }));
      break;
    case "transcript": {
      const id = rest[0];
      const url = flag(rest, "url");
      if (url) {
        // Checked here too, not only in the daemon: the error reads better where the
        // command was typed, and whoever types it is usually a Claude.
        const v = transcriptUrlOf(url);
        if (!v.ok) { console.error(`spoochie transcript --url: ${v.error}`); process.exit(1); }
        out(await rpc({ op: "transcript-url", id, url: v.url, sessionId: whoAmI().sessionId }));
        break;
      }
      const p = join(TRANSCRIPTS_DIR, `${id}.html`);
      if (!existsSync(p)) { console.error(`there is no transcript for ${id} (turn it on with: spoochie config --transcript on)`); process.exit(1); }
      console.log(p);
      console.log(`Publish it with the Artifact tool and save the URL:  spoochie transcript ${id} --url <url>`);
      break;
    }
    default:
      console.log(USAGE);
  }
}

main().catch(e => { console.error(`spoochie: ${e.message}`); process.exit(1); });
