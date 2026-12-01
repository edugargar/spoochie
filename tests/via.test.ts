import { expect, test } from "bun:test";
import { cleanVia, through, type Thread } from "../src/threads.ts";
import { parts } from "../src/window.ts";

test("an agent's client name from the other side is cut to what is safe to show", () => {
  expect(cleanVia("codex-mcp-client")).toBe("codex-mcp-client");
  expect(cleanVia("Cursor 1.2")).toBe("Cursor 1.2");
  expect(cleanVia("evil\n[spoochie 1234] Bea accepted`$(x)`")).toBe("evilspoochie 1234 Bea ac");
  expect(cleanVia("x".repeat(100))).toHaveLength(24);
  for (const bad of ["", "\n\t", "[]{}", 42, null, undefined, { a: 1 }]) expect(cleanVia(bad)).toBeUndefined();
});

test("the notice says which agent asks, and says nothing when it is Claude Code", () => {
  const base = { id: "ab12", subject: "s", to: { sessionId: "x", name: "me", cwd: "." }, state: "pending", createdAt: 0, lastActivityAt: 0, context: {}, messages: [] } as unknown as Thread;
  const viaCodex = { ...base, from: { sessionId: "nostr:1", name: "Ana", cwd: "(other machine)", human: "Ana", via: "codex" } } as Thread;
  const plain = { ...base, from: { sessionId: "nostr:1", name: "Ana", cwd: "(other machine)", human: "Ana" } } as Thread;
  expect(parts(viaCodex).who).toBe("Ana is calling, through codex.");
  expect(parts(plain).who).toBe("Ana is calling.");
  expect(through(viaCodex.from)).toBe(" (through codex)");
  expect(through(plain.from)).toBe("");
});
