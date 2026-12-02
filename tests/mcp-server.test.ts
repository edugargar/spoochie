import { expect, test, afterAll } from "bun:test";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, deadline } from "./wait.ts";

/**
 * `spoochie mcp` as an agent that is not Claude Code sees it: a process on stdio that
 * speaks JSON-RPC. The test is the client, Ana's machine has no Claude Code session at
 * all, and Bea's is an ordinary one. Two real daemons, the relays a shared directory.
 */
const BASE = mkdtempSync(join(tmpdir(), "sp-mcps-"));
const HOME_A = join(BASE, "a"), HOME_B = join(BASE, "b"), NOSTR = join(BASE, "relays");
const REPO_A = join(BASE, "client-app");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ENV = (home: string) => ({ ...process.env, SPOOCHIE_HOME: home, SPOOCHIE_NOSTR_DIR: NOSTR, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_WINDOW: "background" });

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
const thread = (home: string, id: string) => { const p = join(home, "threads", `${id}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null; };

/** A minimal MCP client: one JSON line per request, answers matched by id. */
function mcpClient(child: ChildProcess) {
  let buf = "", next = 1;
  const waiting = new Map<number, (m: any) => void>();
  const stray: any[] = [];
  child.stdout!.on("data", d => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = JSON.parse(line);
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); } else stray.push(m);
    }
  });
  const request = (method: string, params?: any): Promise<any> => new Promise(resolve => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name: string, args: any = {}) => {
    const r = await request("tools/call", { name, arguments: args });
    return { text: r.result.content.map((c: any) => c.text).join("\n") as string, isError: Boolean(r.result.isError) };
  };
  return { request, call, stray, notify: (method: string) => child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n") };
}

const B = fakeInbox("mcpsb");
const procs: ChildProcess[] = [];
afterAll(() => { for (const p of procs) p.kill(); B.server.close(); });

test("an agent on stdio asks Bea's Claude: initialize, contacts, open, wait, say, close", async () => {
  const { myKeys } = await import("../src/nostr.ts");
  const ka = myKeys({} as any), kb = myKeys({} as any);
  mkdirSync(REPO_A, { recursive: true });
  for (const [home, k, other, me, otherName] of [[HOME_A, ka, kb, "Ana", "Bea"], [HOME_B, kb, ka, "Bea", "Ana"]] as const) {
    mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, "threads"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "config.json"), JSON.stringify({
      guardian: false, transcript: false, aside: false, human: me,
      nostr: { sk: k.sk, pk: k.pk, relays: ["wss://x"] },
      contacts: { [otherName.toLowerCase()]: { id: otherName === "Ana" ? "U_A" : "U_B", name: otherName, npub: other.pk, relays: ["wss://x"] } },
    }), { mode: 0o600 });
    procs.push(spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], { env: ENV(home), stdio: "ignore" }));
  }
  writeFileSync(join(HOME_B, "sessions", "U_B.json"), JSON.stringify({ sessionId: "U_B", name: "repo-bea", cwd: HOME_B, socket: B.sock, token: "t", pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
  for (let i = 0; i < 60 && !(existsSync(join(HOME_A, "daemon.sock")) && existsSync(join(HOME_B, "daemon.sock"))); i++) await sleep(100);

  const agent = spawn("bun", ["run", CLI, "mcp"], { env: { ...ENV(HOME_A), SPOOCHIE_CWD: REPO_A }, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(agent);
  const c = mcpClient(agent);

  const init = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex-mcp-client", version: "1" } });
  expect(init.result.protocolVersion).toBe("2025-06-18");
  expect(init.result.serverInfo.name).toBe("spoochie");
  expect(init.result.instructions).toContain("call wait");
  c.notify("notifications/initialized");

  // The agent asks; it gets no tool to accept, take or release.
  const tools = (await c.request("tools/list")).result.tools.map((t: any) => t.name);
  expect(tools).toEqual(["contacts", "open", "wait", "say", "list", "close"]);

  expect((await c.call("contacts")).text).toContain("@Bea");

  // A bare contact name is @bea, not a session on this machine.
  const opened = await c.call("open", { to: "bea", subject: "the retry limit", body: "what is MAX_RETRIES in src/config.ts?" });
  expect(opened.isError).toBe(false);
  const id = opened.text.match(/spoochie (\w+) with/)![1];
  expect(await until(() => B.got.some(x => x.includes(`spoochie accept ${id}`) && x.includes("MAX_RETRIES")))).toBe(true);
  // Bea sees Ana, the person. Ana's own machine names the session by repo and agent.
  expect(thread(HOME_B, id).from.human).toBe("Ana");
  expect(thread(HOME_A, id).from.name).toBe("client-app-codexmcpclient");

  expect((await rpc(HOME_B, { op: "accept", sessionId: "U_B", id, by: "Bea", here: true })).ok).toBe(true);
  let got = "";
  for (let i = 0; i < 5 && !got.includes("accepted the tunnel"); i++) got += (await c.call("wait", { seconds: 3 })).text;
  expect(got).toContain("accepted the tunnel");
  // The turn says "spoochie say"; the agent is told what that means for it.
  expect(got).toContain("call the say tool");

  await rpc(HOME_B, { op: "say", sessionId: "U_B", id, text: "MAX_RETRIES is 4, in src/config.ts line 3" });
  got = "";
  for (let i = 0; i < 5 && !got.includes("MAX_RETRIES is 4"); i++) got += (await c.call("wait", { seconds: 3 })).text;
  expect(got).toContain("MAX_RETRIES is 4");

  expect((await c.call("say", { id, text: "thanks, that was it" })).isError).toBe(false);
  expect(await until(() => B.got.some(x => x.includes("thanks, that was it")))).toBe(true);

  expect((await c.call("list")).text).toContain(id);

  // Errors come back as errors, not as a crash.
  expect((await c.call("say", { id: "nope", text: "x" })).isError).toBe(true);
  expect((await c.request("resources/list")).error.code).toBe(-32601);

  // The agent hangs up with the spoochie still open: it closes on both machines, and the
  // agent's record is gone.
  agent.stdin!.end();
  expect(await until(() => thread(HOME_B, id)?.state === "closed")).toBe(true);
  expect(await until(() => readdirSync(join(HOME_A, "sessions")).length === 0)).toBe(true);
  expect(c.stray).toEqual([]);
}, deadline(60_000));

test("two agents, no Claude Code anywhere: one asks, the other answers after its person's yes", async () => {
  const { myKeys } = await import("../src/nostr.ts");
  const HOME_C = join(BASE, "c"), HOME_D = join(BASE, "d"), REPO_C = join(BASE, "app-c"), REPO_D = join(BASE, "app-d");
  const kc = myKeys({} as any), kd = myKeys({} as any);
  for (const [home, repo, k, other, me, otherName] of [[HOME_C, REPO_C, kc, kd, "Cai", "Dan"], [HOME_D, REPO_D, kd, kc, "Dan", "Cai"]] as const) {
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, "threads"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "config.json"), JSON.stringify({
      guardian: false, transcript: false, aside: true, human: me,
      nostr: { sk: k.sk, pk: k.pk, relays: ["wss://x"] },
      contacts: { [otherName.toLowerCase()]: { id: `U_${otherName}`, name: otherName, npub: other.pk, relays: ["wss://x"] } },
    }), { mode: 0o600 });
    procs.push(spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], { env: ENV(home), stdio: "ignore" }));
  }
  for (let i = 0; i < 60 && !(existsSync(join(HOME_C, "daemon.sock")) && existsSync(join(HOME_D, "daemon.sock"))); i++) await sleep(100);

  const start = (home: string, repo: string, client: string) => {
    const p = spawn("bun", ["run", CLI, "mcp"], { env: { ...ENV(home), SPOOCHIE_CWD: repo }, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(p);
    const c = mcpClient(p);
    return { p, c, init: c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: client, version: "1" } }) };
  };

  // Cai's agent asks while Dan has nothing running at all.
  const cai = start(HOME_C, REPO_C, "codex");
  await cai.init;
  const opened = await cai.c.call("open", { to: "dan", subject: "the retry limit", body: "what is MAX_RETRIES in src/config.ts?" });
  expect(opened.isError).toBe(false);
  const id = opened.text.match(/spoochie (\w+) with/)![1];
  expect(await until(() => thread(HOME_D, id) !== null)).toBe(true);

  // Dan's agent starts later and claims it: it learns that something waits, not what.
  const dan = start(HOME_D, REPO_D, "gemini");
  await dan.init;
  expect(await until(() => thread(HOME_D, id)?.to?.agent === true)).toBe(true);
  let seen = "";
  for (let i = 0; i < 4 && !seen.includes(`spoochie accept ${id}`); i++) seen += (await dan.c.call("wait", { seconds: 2 })).text;
  expect(seen).toContain(`spoochie accept ${id}`);
  expect(seen).not.toContain("MAX_RETRIES");

  // Dan says yes (the CLI asks him first; here, straight to the daemon as it would after).
  const danSession = thread(HOME_D, id).to.sessionId;
  // Without a desktop the daemon takes the id typed again; with one it would show a window.
  expect((await rpc(HOME_D, { op: "accept", sessionId: danSession, id, by: "Dan", typed: id })).ok).toBe(true);
  seen = "";
  for (let i = 0; i < 4 && !seen.includes("MAX_RETRIES"); i++) seen += (await dan.c.call("wait", { seconds: 2 })).text;
  expect(seen).toContain("MAX_RETRIES");

  expect((await dan.c.call("say", { id, text: "MAX_RETRIES is 7, in src/config.ts" })).isError).toBe(false);
  let got = "";
  for (let i = 0; i < 6 && !got.includes("MAX_RETRIES is 7"); i++) got += (await cai.c.call("wait", { seconds: 2 })).text;
  expect(got).toContain("accepted the tunnel");
  expect(got).toContain("MAX_RETRIES is 7");

  expect((await cai.c.call("close", { id })).isError).toBe(false);
  expect(await until(() => thread(HOME_D, id)?.state === "closed")).toBe(true);
  cai.p.stdin!.end(); dan.p.stdin!.end();
}, deadline(60_000));
