import { expect, test } from "bun:test";
import { execArg, wantedUnit, pathFromUnit, installSystemd, systemdInstalled } from "../src/startup.ts";

test("an ExecStart argument survives systemd's splitting, quoting and expansion", () => {
  expect(execArg("/usr/local/bin/bun")).toBe("/usr/local/bin/bun");
  // A space would split it in two.
  expect(execArg("/home/sam/My Tools/bun")).toBe('"/home/sam/My Tools/bun"');
  // % starts a specifier and $ a variable; both are doubled to mean themselves.
  expect(execArg("/opt/100%/bun")).toBe("/opt/100%%/bun");
  expect(execArg("/opt/$HOME/bun")).toBe("/opt/$$HOME/bun");
  expect(execArg('/a "b"')).toBe('"/a \\"b\\""');
});

test("the unit restarts the daemon, logs to its file, and starts with the person's session", () => {
  const u = wantedUnit(["/usr/local/bin/bun", "run", "/home/sam/.claude/plugins/cache/spoochie/0.10.1/src/daemon.ts"], "/home/sam/.local/bin");
  expect(u).toContain("ExecStart=/usr/local/bin/bun run /home/sam/.claude/plugins/cache/spoochie/0.10.1/src/daemon.ts");
  expect(u).toContain("Restart=always");
  expect(u).toContain("WantedBy=default.target");
  expect(u).toMatch(/StandardOutput=append:.*daemon/);
  // claude has to be on its PATH, or no accepted spoochie can be handled (see findClaude).
  expect(pathFromUnit(u)?.split(":")).toContain("/home/sam/.local/bin");
  expect(pathFromUnit(u)?.split(":")).toContain("/usr/local/bin");
});

test("a path with a space or a percent sign reads back the same from the unit", () => {
  const u = wantedUnit(["/home/sam/My Tools/bun", "daemon"], "/home/sam/100%/bin");
  expect(pathFromUnit(u)?.split(":")).toContain("/home/sam/100%/bin");
  expect(pathFromUnit(u)?.split(":")).toContain("/home/sam/My Tools");
});

test("in a lab (SPOOCHIE_HOME) nothing is installed, on any platform", () => {
  expect(process.env.SPOOCHIE_HOME).toBeTruthy();
  expect(installSystemd()).toBe("no");
  expect(systemdInstalled()).toBe(false);
});

// systemd's own parser, where there is one (the Linux CI runner). It checks every
// directive and that ExecStart points at an executable.
const analyze = (() => { try { return Bun.spawnSync(["systemd-analyze", "--version"]).exitCode === 0; } catch { return false; } })();
test.if(process.platform === "linux" && analyze)("systemd-analyze accepts the unit as written", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(process.env.SPOOCHIE_HOME!, "unit-"));
  const file = join(dir, "spoochie.service");
  writeFileSync(file, wantedUnit([process.execPath, "run", "/tmp/with space/daemon.ts"], "/opt/100%/bin"));
  const r = Bun.spawnSync(["systemd-analyze", "verify", file]);
  // verify also loads the machine's own units and warns about them (on the CI runner,
  // xfs_scrub and walinuxagent use the removed CPUAccounting=). Only lines about ours count.
  const ours = r.stderr.toString().split("\n").filter(l => l.includes(dir));
  expect(ours).toEqual([]);
  expect(r.exitCode).toBe(0);
});

test("a line break in a path cannot start another directive in the unit", () => {
  // Found in the review of 2026-12-01: execArg quoted spaces but left a line break as it was.
  expect(execArg("/opt/x\nExecStartPre=/bin/evil")).toBe('"/opt/x\\nExecStartPre=/bin/evil"');
  const u = wantedUnit(["/usr/bin/bun", "run", "/opt/x\nExecStartPre=/bin/evil"], null);
  expect(u.split("\n").some(l => l.startsWith("ExecStartPre="))).toBe(false);
});
