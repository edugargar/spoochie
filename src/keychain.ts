/**
 * Secrets in the macOS keychain instead of a text file.
 *
 * `config.json` holds the ed25519 private key you sign with, the Nostr secret key that
 * decrypts everything sent to you, and the team's bot token. All three in the clear,
 * protected only by the file permissions (0600). That means any process running as you
 * (an npm dependency, a script pasted from the internet, anything) can impersonate you by
 * reading a file.
 *
 * Not in the keychain: getting them out of there goes through the system, which the user
 * controls. It is not magic and does not protect against everything, but it swaps "read a
 * file" for "ask the system for permission", which is exactly the difference that matters.
 *
 * It is optional and turned on by hand (`spoochie keychain on`). An automatic migration of
 * someone's keys is the kind of thing that, if it goes wrong, locks that person out of
 * their own contacts with no way back.
 */
import { execFileSync } from "node:child_process";

/** What stays written in config.json in place of the secret. Up to 0.10 it was
 *  "@llavero"; config.ts reads that as this one on load. */
export const MARKER = "@keychain";
export const OLD_MARKER = "@llavero";
/** A value that stands for a secret kept in the keychain, in either spelling. */
export const isMarker = (v: unknown) => v === MARKER || v === OLD_MARKER;

const SERVICE = "spoochie";

export function available(): boolean {
  if (process.platform !== "darwin") return false;
  // The keychain is one per macOS user, not one per SPOOCHIE_HOME: a test that stored a
  // secret here wrote into the real person's keychain (0.10 webhook test, 2026-10-10).
  if (process.env.SPOOCHIE_KEYCHAIN_OFF === "1") return false;
  try { execFileSync("security", ["-h"], { stdio: "ignore" }); return true; } catch { return false; }
}

export function store(account: string, secret: string): boolean {
  try {
    // -U updates it if it was already there; -w passes it as an argument, which is how `security` does it.
    execFileSync("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", account, "-w", secret], { stdio: "ignore" });
    return true;
  } catch { return false; }
}

export function read(account: string): string | null {
  try {
    return execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch { return null; }
}

export function remove(account: string): boolean {
  try { execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", account], { stdio: "ignore" }); return true; } catch { return false; }
}

/** The secrets to move, with the name they live under in the keychain. The account names
 *  (the values) stay Spanish: they are already stored in people's keychains, and renaming
 *  one means moving a secret through `security`, which is exactly the migration this file
 *  refuses to do on its own. The webhook came in 0.10: anyone holding its URL can post in
 *  your Slack as your notices. */
export const ACCOUNTS = { signing: "clave-de-firma", nostr: "clave-nostr", bot: "token-de-bot", webhook: "webhook-slack" } as const;
