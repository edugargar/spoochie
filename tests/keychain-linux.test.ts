import { expect, test } from "bun:test";

/**
 * The Linux keychain against a real Secret Service. Only where one was started for the
 * test (CI: dbus-run-session plus an unlocked gnome-keyring-daemon, flagged with
 * SPOOCHIE_TEST_KEYRING=1): on a person's machine it would write into their own keyring.
 */
test.if(process.platform === "linux" && process.env.SPOOCHIE_TEST_KEYRING === "1")("a secret goes into the Secret Service through stdin, reads back, and is removed", async () => {
  const off = process.env.SPOOCHIE_KEYCHAIN_OFF;
  delete process.env.SPOOCHIE_KEYCHAIN_OFF;
  try {
    const L = await import("../src/keychain.ts");
    expect(L.backend()).toBe("secret-tool");
    const account = "test-roundtrip";
    const secret = "nsec1 with spaces and 'quotes' and $dollars";
    expect(L.store(account, secret)).toBe(true);
    expect(L.read(account)).toBe(secret);
    expect(L.remove(account)).toBe(true);
    expect(L.read(account)).toBeNull();
  } finally {
    process.env.SPOOCHIE_KEYCHAIN_OFF = off;
  }
});
