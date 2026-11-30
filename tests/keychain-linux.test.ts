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

// Found by the test above in CI: secret-tool answers --version with its usage and exit 2,
// so a check that ran it found no Secret Service on any Linux machine. A stand-in that
// behaves the same way must still be found. Only backend() runs: nothing is stored.
test.if(process.platform === "linux")("a secret-tool that exits 2 on --version is still found", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(process.env.SPOOCHIE_HOME!, "bin-"));
  writeFileSync(join(dir, "secret-tool"), "#!/bin/sh\necho 'usage: secret-tool store ...' >&2\nexit 2\n", { mode: 0o755 });
  const off = process.env.SPOOCHIE_KEYCHAIN_OFF, path = process.env.PATH;
  delete process.env.SPOOCHIE_KEYCHAIN_OFF;
  process.env.PATH = dir;
  try {
    const L = await import("../src/keychain.ts");
    expect(L.backend()).toBe("secret-tool");
  } finally {
    process.env.PATH = path;
    if (off !== undefined) process.env.SPOOCHIE_KEYCHAIN_OFF = off;
  }
});
