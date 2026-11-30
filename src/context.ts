/**
 * What travels with a spoochie about the repo it was opened from. The CLI and the MCP
 * server (mcp.ts) send the same thing.
 */
import { execFileSync } from "node:child_process";

export function git(cwd: string, args: string[]): string | undefined {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined; }
  catch { return undefined; }
}

/** The fixed, small envelope: branch, SHA, touched files. Nothing else automatic:
 *  attaching too much is handy until the day a .env slips into the envelope. */
export function autoContext(cwd: string) {
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch) return {};
  return {
    branch,
    sha: git(cwd, ["rev-parse", "HEAD"]),
    files: git(cwd, ["diff", "--name-only", "HEAD"])?.split("\n").filter(Boolean).slice(0, 12),
  };
}
