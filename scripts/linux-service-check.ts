#!/usr/bin/env bun
/**
 * The systemd user service, end to end, on a real Linux machine with a user manager.
 * CI runs it on a throwaway runner. It installs the unit in the runner's real home,
 * so do not run it on a machine you care about.
 *
 *   1. installSystemd() writes the unit and starts it: "installed".
 *   2. The daemon beats, under systemd (`is-active`).
 *   3. Run again with nothing changed: "same", and the same daemon keeps running.
 *   4. Kill the daemon: systemd starts a new one (Restart=always, RestartSec=10).
 *   5. The uninstall steps from docs/DEPLOYING.md leave nothing running.
 */
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";

if (process.platform !== "linux" || process.env.SPOOCHIE_HOME) {
  console.error("linux-service-check: Linux only, and without SPOOCHIE_HOME (a lab installs nothing)");
  process.exit(2);
}
const S = await import("../src/startup.ts");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sc = (...a: string[]) => { try { return execFileSync("systemctl", ["--user", ...a], { encoding: "utf8" }).trim(); } catch (e) { return String((e as { stdout?: string }).stdout ?? "").trim(); } };
let failed = 0;
const step = (ok: boolean, what: string, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`); if (!ok) failed++; };
async function until(f: () => boolean, ms: number) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(250); } return f(); }

const first = S.installSystemd();
step(first === "installed", "the unit is installed and started", first);
step(existsSync(S.unitPath()), "the unit file is where DEPLOYING.md says", S.unitPath());
step(await until(() => sc("is-active", S.UNIT) === "active", 15_000), "systemd reports it active", sc("is-active", S.UNIT));
step(await until(() => (S.heartbeatAge() ?? 99) < 30, 30_000), "the daemon beats", `heartbeat ${S.heartbeatAge()?.toFixed(1)} s old`);
const pid = S.pidAlive();
step(pid !== null, "the daemon holds the lock", String(pid));
step(S.systemdInstalled() && S.serviceInstalled(), "doctor would say: under systemd");

const again = S.installSystemd();
step(again === "same", "a second run changes nothing", again);
step(S.pidAlive() === pid, "and the same daemon keeps running", `${S.pidAlive()} vs ${pid}`);

if (pid) process.kill(pid, "SIGKILL");
step(await until(() => { const p = S.pidAlive(); return p !== null && p !== pid; }, 30_000), "killed, systemd starts a new daemon", `${pid} -> ${S.pidAlive()}`);

sc("disable", "--now", S.UNIT);
rmSync(S.unitPath(), { force: true });
sc("daemon-reload");
step(await until(() => S.pidAlive() === null, 10_000), "the uninstall steps leave no daemon running", String(S.pidAlive()));
step(sc("is-enabled", S.UNIT) !== "enabled", "and nothing enabled", sc("is-enabled", S.UNIT) || "not found");

console.log(failed ? `\n${failed} step(s) failed` : "\nAll good");
process.exit(failed ? 1 : 0);
