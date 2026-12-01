/**
 * Files between machines, screenshots mostly.
 *
 * On one machine a file travels as an absolute path, and the Claude on the other end
 * opens it with its own permissions. Across machines that path does not exist, so the
 * bytes travel over Nostr in chunks (nostr.ts) and the daemon on the other side puts
 * them back together in its own spool before handing the path to its session.
 */
import { statSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./paths.ts";

export const MAX_BYTES = 10 * 1024 * 1024;
export const SPOOL = join(ROOT, "files");

/**
 * Whatever someone left parked in the spool of a thread that never came to exist.
 *
 * Files travel in chunks and relays do not keep order, so a chunk can arrive before
 * the invite and has to wait here. Fine so far. What nobody planned for is the invite
 * never arriving: the daemon's sweep walks the threads, and nobody looks after a thread
 * that does not exist. Measured: a contact sends a file with a made-up id and it sits
 * in the spool forever, never showing up anywhere a person would see it.
 *
 * It also breaks the rule everything else rests on: nothing happens until you accept.
 * Someone else's file on your disk before you were asked means something did happen.
 *
 * It gets the same treatment as an unaccepted spoochie. A directory with a live thread
 * is left alone: `purge` handles that one on close.
 */
export function sweepOrphans(hasThread: (id: string) => boolean, ttlMs: number, now = Date.now()): string[] {
  if (!existsSync(SPOOL)) return [];
  const swept: string[] = [];
  for (const id of readdirSync(SPOOL)) {
    if (hasThread(id)) continue;
    const dir = join(SPOOL, id);
    try {
      if (now - statSync(dir).mtimeMs < ttlMs) continue;
      rmSync(dir, { recursive: true, force: true });
      swept.push(id);
    } catch {}
  }
  return swept;
}
