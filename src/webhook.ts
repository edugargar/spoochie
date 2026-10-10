/**
 * Your own Slack, told by your own daemon.
 *
 * The Slack notice for a spoochie over Nostr used to be a DM from the opener's bot, so
 * someone without a bot notified nobody, and only Edu had one. Now each person who wants
 * Slack notices sets an incoming webhook of their own (`avisos.slackWebhook`) and the
 * daemon posts one line there when a spoochie reaches the notice step. Nobody holds
 * anyone else's token.
 *
 * The webhook URL is the credential: whoever has it can post in that channel. It never
 * goes to the log, and neither does a fetch error, which can carry it.
 */
import * as T from "./threads.ts";
import type { Mode } from "./dialog.ts";

/** Slack reads <, > and & as markup: a subject with <!channel> in it would ping a whole channel. */
const plain = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The line. Who and the subject, and where to answer. The subject is the opener's text:
 * if the guardian held their first message, the subject is left out too, because it was
 * written by the same hand and Slack is a place other eyes and other tools read.
 */
export function noticeText(t: T.Thread, mode: Mode): string {
  const who = plain(t.from.human ?? t.from.name);
  const held = t.messages[0]?.retenido === "si";
  const where = mode === "dialog" ? "Answer in the notice on your Mac." : "It is waiting in your Claude Code session.";
  return held
    ? `${who} opened a spoochie with you. The guardian held the first message, so the subject is not repeated here. ${where}`
    : `${who} opened a spoochie with you: "${plain(T.outsideSubject(t.subject))}". ${where}`;
}

/** Posts it. Fire and forget for the caller: a slow Slack must not hold the notice. */
export async function post(url: string, text: string, log: (...a: unknown[]) => void, timeoutMs = 5000, f: typeof fetch = fetch): Promise<boolean> {
  // Plain http only to this machine (the tests' fake Slack): the notice names people.
  if (!/^https:\/\/\S+$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\S*$/.test(url)) { log("webhook", "the Slack webhook is not an https URL; not posted"); return false; }
  try {
    const r = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) { log("webhook", `Slack answered ${r.status}; notice not posted`); return false; }
    return true;
  } catch (e) {
    log("webhook", "could not reach the Slack webhook:", (e as { name?: string })?.name ?? "error");
    return false;
  }
}
