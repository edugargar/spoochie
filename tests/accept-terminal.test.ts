import { expect, test, afterAll, beforeAll } from "bun:test";
import net from "node:net";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./wait.ts";

/**
 * Letting a spoochie in to an agent, from a plain terminal. The agent can run
 * `spoochie accept` too, so the yes comes through a window the person clicks (here, a
 * program standing in for it through SPOOCHIE_NOTICE), or the id typed again.
 */
const HOME = mkdtempSync(join(tmpdir(), "sp-acc-"));
const BIN = mkdtempSync(join(tmpdir(), "sp-acc-bin-"));
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let daemon: ChildProcess;

function rpc(req: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection({ path: join(HOME, "daemon.sock") });
    let buf = "";
    c.on("error", reject);
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", d => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); } });
  });
}
const thread = (id: string) => JSON.parse(readFileSync(join(HOME, "threads", `${id}.json`), "utf8"));

function button(name: string) {
  const p = join(BIN, `press-${name.replace(/\W/g, "")}`);
  writeFileSync(p, `#!/bin/sh\nprintf '%s' "$1" > "${p}.shown"\necho "${name}"\n`);
  chmodSync(p, 0o755);
  return p;
}
function cli(args: string[], notice: string) {
  const env: Record<string, string | undefined> = { ...process.env, SPOOCHIE_HOME: HOME, SPOOCHIE_NOTICE: notice, SPOOCHIE_OFFLINE: "1" };
  delete env.CLAUDE_CODE_MESSAGING_SOCKET;
  delete env.CLAUDE_CODE_MESSAGING_TOKEN;
  return spawnSync("bun", ["run", CLI, ...args], { env: env as NodeJS.ProcessEnv, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}
function pending(id: string, agent: boolean) {
  const now = Date.now();
  writeFileSync(join(HOME, "threads", `${id}.json`), JSON.stringify({
    id, subject: "the retry limit", state: "pending", createdAt: now, lastActivityAt: now, context: {}, transport: "nostr",
    from: { sessionId: "nostr:" + "b".repeat(64), name: "Bea", cwd: "(other machine)", human: "Bea" },
    to: { sessionId: agent ? "M_A" : "U_A", name: agent ? "repo-ana-codex" : "repo-ana", cwd: HOME, human: "Ana", agent: agent || undefined },
    messages: [{ at: now, from: "nostr:" + "b".repeat(64), author: "claude", kind: "text", text: "what is MAX_RETRIES in your config?" }],
  }), { mode: 0o600 });
}

beforeAll(async () => {
  mkdirSync(join(HOME, "sessions"), { recursive: true, mode: 0o700 });
  mkdirSync(join(HOME, "threads"), { recursive: true, mode: 0o700 });
  writeFileSync(join(HOME, "config.json"), JSON.stringify({ human: "Ana", guardian: false, transcript: false, aside: true }), { mode: 0o600 });
  writeFileSync(join(HOME, "sessions", "M_A.json"), JSON.stringify({ sessionId: "M_A", name: "repo-ana-codex", cwd: HOME, socket: "", token: "", pid: process.pid, startedAt: Date.now(), kind: "mcp" }), { mode: 0o600 });
  daemon = spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], { env: { ...process.env, SPOOCHIE_HOME: HOME, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_OFFLINE: "1" }, stdio: "ignore" });
  expect(await until(() => existsSync(join(HOME, "daemon.sock")))).toBe(true);
});
afterAll(() => { daemon?.kill(); });

test("Not now: still pending, and the agent has nothing", async () => {
  pending("acc1", true);
  const no = button("Not now");
  const r = cli(["accept", "acc1"], no);
  expect(r.status).toBe(1);
  // The person saw who asks, which agent answers, and the question.
  const shown = readFileSync(`${no}.shown`, "utf8");
  expect(shown).toContain("Bea wants your agent repo-ana-codex");
  expect(shown).toContain("MAX_RETRIES");
  expect(shown).toContain("permissions you gave it");
  expect(thread("acc1").state).toBe("pending");
  expect((await rpc({ op: "wait", sessionId: "M_A", timeoutMs: 0 })).turns).toEqual([]);
});

test("Let it in: open, the agent gets the question, and no aside is launched", async () => {
  pending("acc2", true);
  const r = cli(["accept", "acc2"], button("Let it in"));
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("Your agent repo-ana-codex has the question now");
  expect(thread("acc2").state).toBe("open");
  const turns = (await rpc({ op: "wait", sessionId: "M_A", timeoutMs: 2000 })).turns.join("\n");
  expect(turns).toContain("MAX_RETRIES");
  expect(turns).toContain("spoochie say acc2");
  expect(existsSync(join(HOME, "aside", "acc2.log"))).toBe(false);
  expect(readFileSync(join(HOME, "daemon.log"), "utf8")).toContain("acc2 by Ana -> agent repo-ana-codex");
});

test("without a desktop and without a terminal, it is not accepted", () => {
  pending("acc3", true);
  expect(cli(["accept", "acc3"], "terminal").status).toBe(1);
  expect(thread("acc3").state).toBe("pending");
});

test("a spoochie for a Claude Code session is not accepted from here", () => {
  pending("acc4", false);
  const r = cli(["accept", "acc4"], button("Let it in"));
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("Claude Code session");
  expect(thread("acc4").state).toBe("pending");
});
