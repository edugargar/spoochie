import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SPOOL } from "../src/files.ts";

/**
 * The spool of a thread that never came to exist.
 *
 * A chunk can arrive before the invite, so it waits in the spool: that is fine and
 * necessary, relays do not keep order. What nobody planned for is the invite never
 * arriving. The daemon's sweep walks the threads, and nobody looked after a thread that
 * does not exist: measured, a file from a contact sat in ~/.claude/spoochie/files/<id>/
 * forever, never showing up anywhere a person would see it. And before anyone had been
 * asked anything.
 */
test("spool left with no thread to claim it is swept; spool with a thread is not", async () => {
  const { sweepOrphans } = await import("../src/files.ts");
  const { mkdirSync, writeFileSync, utimesSync } = await import("node:fs");
  const TTL = 4 * 60 * 60 * 1000;
  const old = (Date.now() - TTL - 60_000) / 1000;

  for (const id of ["orphan", "withthread", "recent"]) {
    mkdirSync(join(SPOOL, id), { recursive: true, mode: 0o700 });
    writeFileSync(join(SPOOL, id, "x.bin"), "x", { mode: 0o600 });
  }
  utimesSync(join(SPOOL, "orphan"), old, old);
  utimesSync(join(SPOOL, "withthread"), old, old);

  const swept = sweepOrphans(id => id === "withthread", TTL);
  expect(swept).toEqual(["orphan"]);
  expect(existsSync(join(SPOOL, "orphan"))).toBe(false);
  // One with a live thread is left alone even if old: `purge` handles it on close.
  expect(existsSync(join(SPOOL, "withthread"))).toBe(true);
  // And one that just arrived is given time for its invite to show up.
  expect(existsSync(join(SPOOL, "recent"))).toBe(true);
});
