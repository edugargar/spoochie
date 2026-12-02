import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./wait.ts";

// Imported from a copy, by path. Not statically: the module's types come from Claude Code
// ("claude-code"), and a static import would put it under tsc. Not the file itself: in
// one `bun test` process aside.ts imports it as text first, Bun caches the file once,
// and this import got the string, with no `register` (a query string does not separate
// them in Bun 1.3.13).
const copy = join(mkdtempSync(join(tmpdir(), "sp-regmod-")), "register.ts");
copyFileSync(join(import.meta.dir, "..", "hooks", "register.ts"), copy);
const { register } = await import(copy);

/**
 * Runs hooks/register.ts itself with a stand-in for Claude Code's `$`. Found in the review
 * of 2026-12-01: the only test read the module as text, so a broken loop or a renamed
 * field in the hook would pass every check and leave each session without its turns.
 */
function plugin(stdout: string) {
  const root = mkdtempSync(join(tmpdir(), "sp-reg-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "spoochie"), `[ "$1" = listen ] || exit 9\nprintf '%s' '${stdout}'\n`);
  return root;
}

function start(root: string, interactive: boolean) {
  const submitted: string[] = [], spawned: string[][] = [], asked: { asUser?: boolean }[] = [];
  let sleeps = 0;
  const $ = {
    plugin: { root },
    process: {
      hookEnv: async () => ({ PATH: process.env.PATH ?? "" }),
      async *spawn({ argv, env }: { argv: string[]; env: Record<string, string> }) {
        spawned.push(argv);
        const p = Bun.spawn(argv, { env, stdout: "pipe" });
        // In two pieces, the second cutting a line in half, as a pipe can deliver it.
        const all = await new Response(p.stdout).text();
        const cut = Math.floor(all.length / 2);
        yield { stream: "stderr", text: "noise\n" };
        yield { stream: "stdout", text: all.slice(0, cut) };
        yield { stream: "stdout", text: all.slice(cut) };
      },
    },
    prompt: { submit: async (req: { text: string; asUser?: boolean }) => { submitted.push(req.text); asked.push(req); } },
    ui: { log: () => {} },
    // After the first run of listen ends, the loop waits here for good.
    clock: { sleep: () => { sleeps++; return new Promise<void>(() => {}); } },
  };
  let handler: any;
  register(((event: string, fn: any) => { if (event === "session.start") handler = fn; }) as any);
  const e = { isInteractive: interactive };
  const result = handler($, e, async () => "started");
  return { result, submitted, spawned, asked, sleeps: () => sleeps };
}

test("the plugin module submits each turn spoochie listen prints, and nothing else", async () => {
  const lines = [JSON.stringify({ text: "[spoochie a1] first" }), "not json", JSON.stringify({ text: "  " }), JSON.stringify({ other: 1 }), JSON.stringify({ text: "[spoochie a1] second" })].join("\n") + "\n";
  const run = start(plugin(lines), true);
  expect(await run.result).toBe("started");
  await until(() => run.sleeps() > 0);
  expect(run.spawned).toEqual([["sh", expect.stringContaining("/bin/spoochie"), "listen"]]);
  expect(run.submitted).toEqual(["[spoochie a1] first", "[spoochie a1] second"]);
  expect(run.sleeps()).toBe(1);
  // Never as the person. Claude Code 2.1.334 frames a plugin's prompt as "The spoochie plugin
  // sent a message" (its non-user frame); with asUser: true it would count as typed by them.
  expect(run.asked.every(r => r.asUser === undefined)).toBe(true);
});

test("a -p run (the aside) does not start listening", async () => {
  const run = start(plugin(""), false);
  expect(await run.result).toBe("started");
  await Bun.sleep(100);
  expect(run.spawned).toEqual([]);
});
