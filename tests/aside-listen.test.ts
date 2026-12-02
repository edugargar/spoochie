import { expect, test, afterAll } from "bun:test";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, chmodSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asidePlugin, windowScript } from "../src/aside.ts";
import { until, deadline } from "./wait.ts";

/**
 * The aside window gets its turns the way the person's own session does: through the
 * plugin module, as "Prompt from the spoochie plugin", not through the inbox socket,
 * where Claude Code put each one under its paragraph about peer sessions and
 * "permission laundering" (real test of 2026-12-02).
 */
const HOME = mkdtempSync(join(tmpdir(), "spoochie-asl-"));
const DAEMON_SOCK = join(HOME, "daemon.sock");
const REPO_A = mkdtempSync(join(tmpdir(), "repo-asla-")), REPO_B = mkdtempSync(join(tmpdir(), "repo-aslb-"));

function fakeInbox(name: string) {
  const sock = join(mkdtempSync(join(tmpdir(), `sp-${name}-`)), "s.sock");
  const got: string[] = [];
  const server = net.createServer(c => {
    let buf = "";
    c.on("data", d => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { const f = JSON.parse(line); if (f.type === "user") got.push(f.message.content); } catch {}
      }
    });
  });
  server.listen(sock);
  return { sock, got, server };
}
function rpc(req: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection({ path: DAEMON_SOCK });
    let buf = "";
    c.on("error", reject);
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", d => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); } });
  });
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const A = fakeInbox("asla"), B = fakeInbox("aslb"), V = fakeInbox("aslv");
let daemon: ChildProcess;
afterAll(() => { daemon?.kill(); A.server.close(); B.server.close(); V.server.close(); });

test("the window loads a plugin that holds only the session's own module, running this daemon's executable", () => {
  const dir = asidePlugin("/opt/sp/spoochie", mkdtempSync(join(tmpdir(), "sp-asp-")));
  const root = join(import.meta.dir, "..");
  expect(readFileSync(join(dir, "hooks", "register.ts"), "utf8")).toBe(readFileSync(join(root, "hooks", "register.ts"), "utf8"));
  // The module alone: no SessionStart hook that would register the window a second time.
  expect(JSON.parse(readFileSync(join(dir, "hooks", "hooks.json"), "utf8"))).toEqual({ modules: ["./register.ts"] });
  expect(JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8")).name).toBe("spoochie");
  expect(readFileSync(join(dir, "bin", "spoochie"), "utf8")).toBe(`#!/bin/sh\nexec /opt/sp/spoochie "$@"\n`);
  expect(statSync(join(dir, "bin", "spoochie")).mode & 0o777).toBe(0o700);

  const s = windowScript({ id: "w1", subject: "x", messages: [] } as any, "/tmp/r", "aside-w1-x", dir);
  expect(s).toContain(`'--plugin-dir' '${dir}'`);
});

test("a listening aside window gets every turn, the first one included, through listen and none through its socket", async () => {
  const bin = mkdtempSync(join(tmpdir(), "sp-claude-asl-"));
  writeFileSync(join(bin, "opener"), `#!/bin/sh\nnohup /bin/sh "$1" >/dev/null 2>&1 &\n`);
  // The window's claude registers the way its SessionStart hook would and stays alive.
  writeFileSync(join(bin, "claude"), `#!/bin/sh
f="$SPOOCHIE_HOME/sessions/$SPOOCHIE_ASIDE_SESSION.json"
cat > "$f.tmp" <<JSON
{"sessionId":"$SPOOCHIE_ASIDE_SESSION","name":"aside-$SPOOCHIE_ASIDE","cwd":"$PWD","socket":"${V.sock}","token":"t","pid":$$,"startedAt":$(date +%s)000,"aside":"$SPOOCHIE_ASIDE"}
JSON
chmod 600 "$f.tmp"
mv "$f.tmp" "$f"
sleep 60
`);
  chmodSync(join(bin, "claude"), 0o755); chmodSync(join(bin, "opener"), 0o755);

  mkdirSync(join(HOME, "sessions"), { recursive: true, mode: 0o700 });
  writeFileSync(join(HOME, "config.json"), JSON.stringify({ guardian: false, transcript: false, aside: true, human: "Edu" }), { mode: 0o600 });
  for (const [id, box, cwd] of [["LA", A, REPO_A], ["LB", B, REPO_B]] as const) {
    writeFileSync(join(HOME, "sessions", `${id}.json`),
      JSON.stringify({ sessionId: id, name: `repo-${id.toLowerCase()}`, cwd, socket: box.sock, token: "t", pid: process.pid, startedAt: Date.now() }),
      { mode: 0o600 });
  }
  daemon = spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SPOOCHIE_HOME: HOME, SPOOCHIE_WINDOW: join(bin, "opener") }, stdio: "ignore",
  });
  for (let i = 0; i < 60 && !existsSync(DAEMON_SOCK); i++) await sleep(100);

  const open = await rpc({ op: "open", sessionId: "LA", to: "repo-lb", subject: "the button", body: "look at your Button" });
  expect(open.ok).toBe(true);
  expect(await until(() => B.got.some(x => x.includes(`spoochie accept ${open.id}`)))).toBe(true);
  expect((await rpc({ op: "accept", sessionId: "LB", id: open.id, by: "Edu" })).window).toBe(true);

  // The window registers; its module starts polling by the Claude process's pid.
  const windowRecord = () => readdirSync(join(HOME, "sessions")).filter(f => f.startsWith("aside-") && f.endsWith(".json")).map(f => { try { return JSON.parse(readFileSync(join(HOME, "sessions", f), "utf8")); } catch { return null; } }).find(r => r && r.socket === V.sock);
  expect(await until(() => Boolean(windowRecord()), 10_000)).toBe(true);
  const pid = windowRecord().pid;

  const turns: string[] = [];
  for (let i = 0; i < 6 && !turns.some(x => x.includes("Subject: the button")); i++) {
    const r = await rpc({ op: "listen", pid, timeoutMs: 3000 });
    expect(r.registered).toBe(true);
    turns.push(...r.turns);
  }
  expect(turns.join("\n")).toContain("look at your Button");

  // A later turn comes the same way.
  const pending = rpc({ op: "listen", pid, timeoutMs: 10_000 });
  await sleep(200);
  expect((await rpc({ op: "say", sessionId: "LA", id: open.id, text: "it is the container, for sure" })).ok).toBe(true);
  expect((await pending).turns.join("\n")).toContain("it is the container");

  await sleep(500);
  expect(V.got).toEqual([]);
}, deadline(40_000));
