import { expect, test, afterAll } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, deadline } from "./wait.ts";

/**
 * `spoochie rotate` between two daemons over a relay in a directory: Edu invites Ana, then
 * rotates; Ana runs the new invite and her hello reaches Edu's new key.
 */
const BASE = mkdtempSync(join(tmpdir(), "sp-rot-"));
const EDU = join(BASE, "edu"), ANA = join(BASE, "ana"), NOSTR = join(BASE, "relays");
const SRC = join(import.meta.dir, "..", "src");
const daemons: ChildProcess[] = [];
afterAll(() => { for (const d of daemons) d.kill(); });
const env = (home: string) => ({ ...process.env, SPOOCHIE_HOME: home, SPOOCHIE_NOSTR_DIR: NOSTR, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_OFFLINE: "1" });
const config = (home: string) => JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
async function cli(home: string, args: string[]) {
  const p = Bun.spawn(["bun", "run", join(SRC, "cli.ts"), ...args], { env: env(home), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
const lineOf = (out: string) => out.split(/\s+/).find(w => w.startsWith("eyJ"))!;
const codeOf = (err: string) => err.match(/(\d{3}) ?(\d{3})/)!.slice(1).join("");

test("after Edu rotates, Ana's join of the new invite keeps one Edu, and Edu's daemon takes her hello on the new key", async () => {
  for (const [home, name] of [[EDU, "Edu"], [ANA, "Ana"]] as const) {
    mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "config.json"), JSON.stringify({ human: name, guardian: false, transcript: false }), { mode: 0o600 });
    daemons.push(spawn("bun", ["run", join(SRC, "daemon.ts")], { env: env(home), stdio: "ignore" }));
  }
  expect(await until(() => existsSync(join(EDU, "daemon.sock")) && existsSync(join(ANA, "daemon.sock")))).toBe(true);

  const first = await cli(EDU, ["invite", "--name", "Ana"]);
  expect(first.code).toBe(0);
  await cli(ANA, ["join", lineOf(first.out), "--code", codeOf(first.err)]);
  expect(await until(() => Object.values(config(EDU).contacts ?? {}).some((x: any) => x.name === "Ana" && x.npub))).toBe(true);
  const oldNp = config(EDU).nostr.pk;

  const rot = await cli(EDU, ["rotate", "--yes"]);
  expect(rot.code).toBe(0);
  const newNp = config(EDU).nostr.pk;
  expect(newNp).not.toBe(oldNp);
  const again = await cli(ANA, ["join", lineOf(rot.out), "--code", codeOf(rot.err)]);
  expect(again.out).toContain("Edu has new keys, signed by their old one");
  const ana = config(ANA);
  expect(Object.keys(ana.contacts)).toEqual(["edu"]);
  expect(ana.contacts.edu.npub).toBe(newNp);
  // Her hello used the invite: Edu's daemon, listening on the new key, spent it.
  expect(await until(() => Object.keys(config(EDU).invites ?? {}).length === 0)).toBe(true);
}, deadline(60_000));
