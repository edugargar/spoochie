/**
 * Secrets in the system keychain instead of a text file: the macOS keychain through
 * `security`, or on Linux the Secret Service (GNOME Keyring, KWallet) through
 * `secret-tool` from libsecret. Without either, they stay in config.json at 0600.
 *
 * `config.json` holds the ed25519 private key you sign with and the Nostr secret key that
 * decrypts everything sent to you. Both in the clear,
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

type Backend = "security" | "secret-tool";

const runs = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: "ignore", timeout: 10_000 }); return true; } catch { return false; } };

/** Which keychain this machine has, if any. */
export function backend(): Backend | null {
  // The keychain is one per user, not one per SPOOCHIE_HOME: a test that stored a secret
  // here wrote into the real person's keychain (0.10 webhook test, 2026-10-10).
  if (process.env.SPOOCHIE_KEYCHAIN_OFF === "1") return null;
  if (process.platform === "darwin") return runs("security", ["-h"]) ? "security" : null;
  // On PATH, not run: secret-tool has no --version, it prints its usage and exits 2,
  // so asking it for one said "no keychain" on every Linux machine (CI, 2026-11-30).
  if (process.platform === "linux") return Bun.which("secret-tool", { PATH: process.env.PATH ?? "" }) ? "secret-tool" : null;
  return null;
}

export const available = (): boolean => backend() !== null;

/** Where the secrets go, for messages: "the macOS keychain" or "the Secret Service". */
export const backendName = (): string => backend() === "secret-tool" ? "the Secret Service (secret-tool)" : "the macOS keychain";

export function store(account: string, secret: string): boolean {
  try {
    if (backend() === "secret-tool") {
      // The secret goes in on stdin, never as an argument another process could read in ps.
      execFileSync("secret-tool", ["store", "--label", `spoochie ${account}`, "service", SERVICE, "account", account], { input: secret, stdio: ["pipe", "ignore", "ignore"], timeout: 10_000 });
      return read(account) === secret;
    }
    // -U updates it if it was already there; -w passes it as an argument, which is how `security` does it.
    execFileSync("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", account, "-w", secret], { stdio: "ignore" });
    return true;
  } catch { return false; }
}

export function read(account: string): string | null {
  try {
    const [cmd, args] = backend() === "secret-tool"
      ? ["secret-tool", ["lookup", "service", SERVICE, "account", account]] as const
      : ["security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"]] as const;
    return execFileSync(cmd, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim() || null;
  } catch { return null; }
}

export function remove(account: string): boolean {
  return backend() === "secret-tool"
    ? runs("secret-tool", ["clear", "service", SERVICE, "account", account])
    : runs("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
}

/** The secrets to move, with the name they live under in the keychain. The account names
 *  (the values) stay Spanish: they are already stored in people's keychains, and renaming
 *  one means moving a secret through `security`, which is exactly the migration this file
 *  refuses to do on its own. */
export const ACCOUNTS = { signing: "clave-de-firma", nostr: "clave-nostr" } as const;

/** Accounts 0.11 and earlier stored for the transport 0.12 removed: a team bot token and
 *  a webhook URL. Nothing reads them any more, and a credential nothing uses is still a
 *  credential, so the daemon deletes them once on start. */
export const RETIRED_ACCOUNTS = ["token-de-bot", "webhook-slack"] as const;

/** Deletes the retired accounts that are still there. Returns which ones went. */
export function dropRetired(): string[] {
  if (!available()) return [];
  return RETIRED_ACCOUNTS.filter(a => read(a) !== null && remove(a));
}
