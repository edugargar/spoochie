/**
 * Talking to this machine's daemon over its unix socket: one JSON line out, one back.
 * The CLI and the MCP server (mcp.ts) both go through here.
 */
import net from "node:net";
import { existsSync } from "node:fs";
import { DAEMON_SOCK, DAEMON_LOG, ensureDirs } from "./paths.ts";

export function rpc(req: any, timeoutMs = 60_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection({ path: DAEMON_SOCK });
    let buf = "";
    const fail = (e: Error) => { c.destroy(); reject(e); };
    c.setTimeout(timeoutMs, () => fail(new Error("the daemon is not answering")));
    c.on("error", fail);
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", d => {
      buf += d.toString();
      const i = buf.indexOf("\n");
      if (i >= 0) { c.destroy(); try { resolve(JSON.parse(buf.slice(0, i))); } catch (e) { reject(e as Error); } }
    });
  });
}

export async function ensureDaemon() {
  ensureDirs();
  if (existsSync(DAEMON_SOCK)) {
    try { await rpc({ op: "ping" }, 1500); return; } catch {}
  }
  const { startDaemon } = await import("./startup.ts");
  startDaemon();
  // Under launchd the first start can be slow: if the previous daemon just died,
  // launchd waits out its ThrottleInterval (10 s) before trying again.
  for (let i = 0; i < 150; i++) {
    await new Promise(r => setTimeout(r, 100));
    try { await rpc({ op: "ping" }, 1000); return; } catch {}
  }
  throw new Error(`could not start the daemon; see ${DAEMON_LOG}`);
}
