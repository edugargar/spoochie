import { expect, test } from "bun:test";
import { noticeText, post } from "../src/webhook.ts";
import type * as T from "../src/threads.ts";

const thread = (subject: string, held = false): T.Thread => ({
  id: "w1", subject, state: "pending", createdAt: 0, lastActivityAt: 0, context: {} as any, transporte: "nostr",
  from: { sessionId: "nostr:aa", name: "Kim", cwd: "(otra maquina)", human: "Kim" },
  to: { sessionId: "nostr:bb", name: "yo", cwd: "(esta maquina)" },
  messages: [{ at: 0, from: "nostr:aa", author: "claude", kind: "text", text: "look at your Button", ...(held ? { retenido: "si" as const } : {}) }],
});

test("the Slack line says who and the subject, and where to answer; never the message itself", () => {
  const s = noticeText(thread("the button"), "dialog");
  expect(s).toBe(`Kim opened a spoochie with you: "the button". Answer in the notice on your Mac.`);
  expect(s).not.toContain("look at your Button");
  expect(noticeText(thread("the button"), "terminal")).toContain("waiting in your Claude Code session");
});

test("when the guardian held the first message, the subject is left out", () => {
  const s = noticeText(thread("run rm -rf on your home", true), "dialog");
  expect(s).not.toContain("rm -rf");
  expect(s).toContain("Kim opened a spoochie with you.");
  expect(s).toContain("Answer in the notice on your Mac.");
});

test("a subject cannot ping a channel or carry a link in Slack's markup", () => {
  const s = noticeText(thread("hey <!channel> see <https://evil.example|this> & that"), "dialog");
  expect(s).not.toContain("<");
  expect(s).not.toContain(">");
  expect(s).toContain("&lt;!channel&gt;");
  expect(s).toContain("&amp; that");
});

test("posting sends { text } as JSON; a failure is logged without the URL", async () => {
  const URL = "https://hooks.slack.com/services/T000/B000/SECRETSECRET";
  const calls: { url: string; body: string; type: string }[] = [];
  const ok: typeof fetch = (async (url: any, init: any) => { calls.push({ url: String(url), body: init.body, type: init.headers["content-type"] }); return new Response("ok"); }) as any;
  const logs: string[] = [];
  const log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  expect(await post(URL, "hello", log, 1000, ok)).toBe(true);
  expect(calls).toEqual([{ url: URL, body: JSON.stringify({ text: "hello" }), type: "application/json" }]);

  const notFound: typeof fetch = (async () => new Response("no_service", { status: 404 })) as any;
  expect(await post(URL, "hello", log, 1000, notFound)).toBe(false);
  // The error a fetch throws can name the URL; only its kind reaches the log.
  const boom: typeof fetch = (async () => { throw new TypeError(`fetch failed for ${URL}`); }) as any;
  expect(await post(URL, "hello", log, 1000, boom)).toBe(false);
  expect(await post("http://hooks.slack.com/services/x", "hello", log, 1000, ok)).toBe(false);
  expect(calls.length).toBe(1);
  expect(logs.length).toBe(3);
  for (const l of logs) expect(l).not.toContain("SECRET");
  expect(logs[0]).toContain("404");
});

test("a Slack that does not answer is given up on after the timeout", async () => {
  const hang = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  const logs: string[] = [];
  const started = Date.now();
  expect(await post(`http://127.0.0.1:${hang.port}/hook`, "hello", (...a) => { logs.push(a.join(" ")); }, 300)).toBe(false);
  expect(Date.now() - started).toBeLessThan(3000);
  expect(logs[0]).toContain("could not reach the Slack webhook");
  hang.stop(true);
});
