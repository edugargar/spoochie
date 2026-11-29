import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Slack as a notifier of your own: one incoming webhook per person, set with no Slack
 * token at all. Before 0.10 the only Slack notice came from the opener's bot, so whoever
 * had no bot notified nobody.
 */
function home() {
  const h = mkdtempSync(join(tmpdir(), "sp-hook-"));
  mkdirSync(join(h, "sessions"), { recursive: true, mode: 0o700 });
  writeFileSync(join(h, "config.json"), JSON.stringify({ human: "Ana", guardian: false, transcript: false }), { mode: 0o600 });
  return h;
}
const cli = (h: string, args: string[]) => spawnSync("bun", ["run", join(import.meta.dir, "..", "src", "cli.ts"), ...args], {
  env: { ...process.env, SPOOCHIE_HOME: h, SPOOCHIE_NOTICE: "terminal", SPOOCHIE_OFFLINE: "1" }, encoding: "utf8",
});
const config = (h: string) => JSON.parse(readFileSync(join(h, "config.json"), "utf8"));

test("the webhook is stored with no Slack token anywhere, and --off clears it", () => {
  const h = home();
  const url = "https://hooks.slack.com/services/T000/B000/abcdef";
  const r = cli(h, ["slack", "webhook", url]);
  expect(r.status).toBe(0);
  expect(config(h).notices.slackWebhook).toBe(url);
  expect(config(h).slack).toBeUndefined();
  expect(cli(h, ["slack", "webhook", "--off"]).status).toBe(0);
  expect(config(h).notices.slackWebhook).toBeUndefined();
});

test("only a Slack webhook URL is taken: the daemon posts to it, so it is not any URL", () => {
  const h = home();
  for (const bad of ["http://hooks.slack.com/services/x", "https://evil.example/hooks.slack.com/x", "https://hooks.slack.com.evil.example/x", ""]) {
    const r = cli(h, ["slack", "webhook", bad]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage:  spoochie slack webhook");
  }
  expect(config(h).notices).toBeUndefined();
});
