import { expect, test } from "bun:test";
import net from "node:net";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What `spoochie say` tells the Claude that sent the message. The aside of a spoochie
 * once read that its message went somewhere it never goes (real test, 0.9.10): it
 * has to name where the message really goes.
 */
const CLI = join(import.meta.dir, "..", "src", "cli.ts");

async function say(transport: string, delivered: string, old = false) {
  const h = mkdtempSync(join(tmpdir(), "sp-say-"));
  mkdirSync(join(h, "sessions"), { recursive: true, mode: 0o700 });
  writeFileSync(join(h, "config.json"), JSON.stringify({ human: "Ana", guardian: false, transcript: false }), { mode: 0o600 });
  // A registered session: this process is alive and the socket path exists.
  const sock = join(h, "inbox.sock");
  writeFileSync(sock, "");
  writeFileSync(join(h, "sessions", "s1.json"), JSON.stringify({ sessionId: "s1", name: "ana", cwd: h, socket: sock, token: "t", pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
  const server = net.createServer(s => s.on("data", () => s.end(JSON.stringify({ ok: true, id: "ab12", state: "open", delivered, ...(old ? { transporte: transport } : { transport }) }) + "\n")));
  await new Promise<void>(r => server.listen(join(h, "daemon.sock"), () => r()));
  try {
    const p = Bun.spawn(["bun", "run", CLI, "say", "ab12", "hello"], {
      env: { ...process.env, SPOOCHIE_HOME: h, CLAUDE_CODE_MESSAGING_SOCKET: sock, SPOOCHIE_OFFLINE: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    await p.exited;
    return out + err;
  } finally { server.close(); }
}

test("say names Nostr, where the message goes", async () => {
  expect(await say("nostr", "published")).toContain("Sent over Nostr, encrypted");
  expect(await say("nostr", "queued")).toContain("goes out over Nostr");
});

test("a daemon one version older answers in Spanish, and say reads it the same", async () => {
  expect(await say("nostr", "publicado", true)).toContain("over Nostr, encrypted");
  expect(await say("nostr", "encolado", true)).toContain("goes out over Nostr");
  expect(await say("nostr", "retenido", true)).toContain("Held by the other side");
});
