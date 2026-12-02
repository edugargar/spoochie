import { expect, test, afterAll } from "bun:test";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, deadline } from "./wait.ts";

/**
 * A spoochie that goes quiet closes on its own, and that is the normal end now (4 min).
 * Up to 0.12.2 each session then got a "closed (... of silence)" turn, and the asking one
 * also "the last thing said was from Bea, with no reply from you": its Claude had read
 * that answer as a turn minutes before, and woke up only to say "noted".
 */
const HOME = mkdtempSync(join(tmpdir(), "spoochie-sil-"));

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

const A = fakeInbox("sila"), B = fakeInbox("silb");
let daemon: ChildProcess;
afterAll(() => { daemon?.kill(); A.server.close(); B.server.close(); });

test("closing by silence sends no turn to the sessions on this machine", async () => {
  mkdirSync(join(HOME, "sessions"), { recursive: true, mode: 0o700 });
  mkdirSync(join(HOME, "threads"), { recursive: true, mode: 0o700 });
  writeFileSync(join(HOME, "config.json"), JSON.stringify({ guardian: false, transcript: false, aside: false, human: "Bea" }), { mode: 0o600 });
  for (const [id, box] of [["SA", A], ["SB", B]] as const) {
    writeFileSync(join(HOME, "sessions", `${id}.json`),
      JSON.stringify({ sessionId: id, name: `repo-${id.toLowerCase()}`, cwd: HOME, socket: box.sock, token: "t", pid: process.pid, startedAt: Date.now() }),
      { mode: 0o600 });
  }
  // Open, answered by B, and silent for longer than either clock (10 min up to 0.12.2).
  const quiet = Date.now() - 11 * 60_000;
  const thread = {
    id: "si1a", subject: "the retry limit", state: "open", createdAt: quiet - 60_000, acceptedAt: quiet - 50_000, lastActivityAt: quiet,
    from: { sessionId: "SA", name: "repo-sa", cwd: HOME, human: "Ana" },
    to: { sessionId: "SB", name: "repo-sb", cwd: HOME, human: "Bea" },
    context: {},
    messages: [
      { at: quiet - 40_000, from: "SA", author: "claude", kind: "text", text: "what is MAX_RETRIES?" },
      { at: quiet, from: "SB", author: "claude", kind: "text", text: "MAX_RETRIES is 4" },
    ],
  };
  writeFileSync(join(HOME, "threads", "si1a.json"), JSON.stringify(thread), { mode: 0o600 });

  daemon = spawn("bun", ["run", join(import.meta.dir, "..", "src", "daemon.ts")], {
    env: { ...process.env, SPOOCHIE_HOME: HOME, SPOOCHIE_WINDOW: "background" }, stdio: "ignore",
  });
  const closed = () => { try { return JSON.parse(readFileSync(join(HOME, "threads", "si1a.json"), "utf8")).state === "closed"; } catch { return false; } };
  expect(await until(closed, 15_000)).toBe(true);
  expect(JSON.parse(readFileSync(join(HOME, "threads", "si1a.json"), "utf8")).closeReason).toBe("4 min of silence");
  await new Promise(r => setTimeout(r, 800));
  expect(A.got).toEqual([]);
  expect(B.got).toEqual([]);
  expect(existsSync(join(HOME, "daemon.log")) && readFileSync(join(HOME, "daemon.log"), "utf8")).toContain("close si1a 4 min of silence");
}, deadline(30_000));
