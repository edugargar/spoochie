import { expect, test } from "bun:test";
import { parts } from "../src/window.ts";
import { dialogText } from "../src/dialog.ts";
import type { Thread } from "../src/threads.ts";

/** The notice says who will answer, because that is what the person says yes to. */
const thread = (agent?: boolean): Thread => ({
  id: "n1", subject: "the retry limit", state: "pending", createdAt: 0, lastActivityAt: 0, context: {},
  from: { sessionId: "nostr:abc", name: "Bea", cwd: "(other machine)", human: "Bea" },
  to: { sessionId: "mcp-1", name: "repo-ana-codex", cwd: "/tmp/repo-ana", human: "Ana", agent },
  messages: [{ at: 0, from: "nostr:abc", author: "claude", kind: "text", text: "what is MAX_RETRIES?" }],
} as Thread);

test("a Claude Code session: a read-only Claude answers in a separate window", () => {
  expect(parts(thread()).footer).toContain("read-only Claude");
});

test("an agent: the notice names it and says it answers with its own permissions", () => {
  const f = parts(thread(true)).footer;
  expect(f).toContain("repo-ana-codex");
  expect(f).toContain("with the permissions you gave it");
  expect(f).not.toContain("read-only");
  expect(dialogText(thread(true))).toContain("with the permissions you gave it");
});
