import { expect, test, afterAll } from "bun:test";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, deadline } from "./wait.ts";

/**
 * A Claude Code session whose spoochie plugin module listens gets its turns through
 * `listen`, not through the inbox socket: the module submits them as the plugin's prompt,
 * which Claude Code neither wraps in its paragraph about peer sessions nor holds.
 * When the listener stops, what it left waiting goes through the socket.
 */
const BASE = mkdtempSync(join(tmpdir(), "sp-listen-"));
const HOME_A = join(BASE, "a"), HOME_B = join(BASE, "b"), NOSTR = join(BASE, "relays");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function fakeInbox(name: string) {
  const sock = join(mkdtempSync(join(tmpdir(), `sp-${name}-`)), "s.sock");
  const got: string[] = [];
  const server = net.createServer(c => {
    let buf = "";
    c.on("data", d => { buf += d.toString(); let i: number; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const f = JSON.parse(line); if (f.type === "user") got.push(f.message.content); } catch {} } });
  });
  server.listen(sock);
  return { sock, got, server };
}
function rpc(home: string, req: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection({ path: join(home, "daemon.sock") });
    let buf = "";
    c.on("error", reject);
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", d => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); } });
  });
}

const A = fakeInbox("lsa"), B = fakeInbox("lsb");
// Ana's Claude process: any live pid that is not Bea's.
const anaClaude = spawn("sleep", ["120"], { stdio: "ignore" });
const daemons: ChildProcess[] = [];
afterAll(() => { for (const d of daemons) d.kill(); anaClaude.kill(); A.server.close(); B.server.close(); });

test("a listening session gets its turns through listen, and the socket gets nothing", async () => {
  const { myKeys } = await import("../src/nostr.ts");
  const ka = myKeys({} as any), kb = myKeys({} as any);
  for (const [home, k, other, me, otherName] of [[HOME_A, ka, kb, "Ana", "Bea"], [HOME_B, kb, ka, "Bea", "Ana"]] as const) {
    mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, "threads"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "config.json"), JSON.stringify({
      guardian: false, transcript: false, aside: false, human: me,
      nostr: { sk: k.sk, pk: k.pk, relays: ["wss://x"] },
      contacts: { [otherName.toLowerCase()]: { id: otherName === "Ana" ? "U_A" : "U_B", name: otherName, npub: other.pk, relays: ["wss://x"] } },
    }), { mode: 0o600 });
  }
  writeFileSync(join(HOME_A, "sessions", "U_A.json"), JSON.stringify({ sessionId: "U_A", name: "repo-ana", cwd: HOME_A, socket: A.sock, token: "t", pid: anaClaude.pid, startedAt: Date.now() }), { mode: 0o600 });
  writeFileSync(join(HOME_B, "sessions", "U_B.json"), JSON.stringify({ sessionId: "U_B", name: "repo-bea", cwd: HOME_B, socket: B.sock, token: "t", pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
  for (const home of [HOME_A, HOME_B]) {
    daemons.push(spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], { env: { ...process.env, SPOOCHIE_HOME: home, SPOOCHIE_NOSTR_DIR: NOSTR, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_WINDOW: "background" }, stdio: "ignore" }));
  }
  for (let i = 0; i < 60 && !(existsSync(join(HOME_A, "daemon.sock")) && existsSync(join(HOME_B, "daemon.sock"))); i++) await sleep(100);

  // A pid with no session record: nothing to listen for yet.
  expect(await rpc(HOME_A, { op: "listen", pid: 1, timeoutMs: 0 })).toEqual({ ok: true, turns: [], registered: false });

  // Ana's module is listening when Bea opens.
  const first = rpc(HOME_A, { op: "listen", pid: anaClaude.pid, timeoutMs: 20_000 });
  await sleep(300);
  const open = await rpc(HOME_B, { op: "open", sessionId: "U_B", to: "@ana", subject: "the retry limit", body: "what is MAX_RETRIES?" });
  expect(open.ok).toBe(true);
  const got = await first;
  expect(got.registered).toBe(true);
  expect(got.turns.join("\n")).toContain(`spoochie accept ${open.id}`);
  await sleep(500);
  expect(A.got).toEqual([]);

  // Ana accepts here; Bea's answer comes on the next poll.
  expect((await rpc(HOME_A, { op: "accept", sessionId: "U_A", id: open.id, by: "Ana", here: true })).ok).toBe(true);
  expect(await until(() => B.got.some(x => x.includes("accepted the tunnel")))).toBe(true);
  await rpc(HOME_B, { op: "say", sessionId: "U_B", id: open.id, text: "MAX_RETRIES is 4" });
  const seen: string[] = [];
  for (let i = 0; i < 5 && !seen.some(x => x.includes("MAX_RETRIES is 4")); i++) seen.push(...(await rpc(HOME_A, { op: "listen", pid: anaClaude.pid, timeoutMs: 3000 })).turns);
  expect(seen.join("\n")).toContain("MAX_RETRIES is 4");
  expect(A.got).toEqual([]);

  // The module stops listening (the session closed it, or it crashed). A turn sent
  // right then waits in the mailbox, and the daemon hands it to the socket.
  await rpc(HOME_B, { op: "say", sessionId: "U_B", id: open.id, text: "and the backoff is 2 s" });
  expect(await until(() => A.got.some(x => x.includes("and the backoff is 2 s")), 25_000)).toBe(true);
  expect((await rpc(HOME_A, { op: "listen", pid: anaClaude.pid, timeoutMs: 0 })).turns).toEqual([]);
}, deadline(60_000));

test("the plugin declares the module, and the module submits each line as the plugin's prompt", () => {
  const root = join(import.meta.dir, "..");
  const hooks = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8"));
  expect(hooks.modules).toEqual(["./register.ts"]);
  const mod = readFileSync(join(root, "hooks", "register.ts"), "utf8");
  expect(mod).toContain("'listen'");
  expect(mod).toContain("$.prompt.submit({ text, wait: false })");
  // Never as the person's own words: the turn is the other side's, not theirs.
  expect(mod).not.toContain("asUser");
});
