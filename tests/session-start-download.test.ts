import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * The session hook without Bun downloads the binary. Found in the review of 2026-12-01:
 * curl ran with no time limit, so a stalled connection held the session start, and two
 * sessions starting at once wrote the same $BIN.tmp.
 */
test("without Bun the hook downloads with a time limit, to a file of its own, and leaves nothing behind", () => {
  const bin = mkdtempSync(join(tmpdir(), "sp-ss-bin-"));
  const home = mkdtempSync(join(tmpdir(), "sp-ss-home-"));
  const log = join(bin, "curl.log");
  // A curl that times out (28), after noting how it was called and leaving a partial file.
  writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$@" >> "${log}"\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo partial > "$2"; shift; done\nexit 28\n`);
  chmodSync(join(bin, "curl"), 0o755);
  const hook = new URL("../hooks/session-start.sh", import.meta.url).pathname;
  // /usr/bin and /bin only: no Bun there, so the hook takes the download path.
  const r = spawnSync("/bin/sh", [hook], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, SPOOCHIE_HOME: home }, encoding: "utf8" });
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("could not be downloaded");
  const calls = readFileSync(log, "utf8");
  expect(calls).toContain("--max-time");
  expect(calls).toContain("--connect-timeout");
  expect(calls).toMatch(/-o \S+\.tmp\.\d+/);
  expect(readdirSync(join(home, "bin"))).toEqual([]);
  expect(existsSync(join(home, "startup.txt"))).toBe(true);
});
