/**
 * Each person's ed25519 key, born at join. The public half travels in the invite and in
 * the join hello, and a group admin lists it in the roster, which the admin signs with
 * their own (groups.ts). Members pin an admin's key the first time they see it, like SSH.
 */
import { generateKeyPairSync } from "node:crypto";
import * as Cfg from "./config.ts";

export type Keys = { pub: string; priv: string };

/** What a message's signature said when it arrived. Over Nostr the seal already proves
 *  the sender, so it is always "ok"; thread files written by 0.11 and earlier can hold
 *  the other values, which threads.ts translates on load from their Spanish names. */
export type Verdict = "ok" | "new" | "old" | "expired" | "misaddressed" | "downgraded" | "unknown" | "unsigned" | "bad";

export function newKeys(): Keys {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    pub: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    priv: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

/** My keys, created the first time. */
export function myKeys(c: Cfg.Config): Keys {
  if (!c.keys) { c.keys = newKeys(); Cfg.save(c); }
  return c.keys;
}
