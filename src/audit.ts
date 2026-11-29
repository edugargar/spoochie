/**
 * The log of what people decided.
 *
 * `daemon.log` exists and is good for debugging, but it mixes everything and gets rotated
 * without a second look: what lives there is a process's state. What is missing is the
 * other question, the one asked after something happens: who opened, who accepted, what
 * the guardian held back, who released it and when. Today that is spread across the Slack
 * thread (deleted on close), the transcript (same) and the daemon log (nobody reads it).
 *
 * It goes here, one line per fact, in plain text, never deleted. Only facts and names,
 * never the text of the messages: deleting on close has to stay true, and a log that kept
 * the conversation would turn it into a lie.
 */
import { appendFileSync, readFileSync, existsSync, chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ROOT, ensureDirs, migrateState } from "./paths.ts";

export const FILE = join(ROOT, "audit.log");
/** Its name up to 0.10. The log is never rewritten, so the old file is moved as it is.
 *  A 0.10 daemon still running right after the update can start it again; what it wrote
 *  there is appended to the new file the next time either is touched. */
const OLD_FILE = join(ROOT, "auditoria.log");
function adoptOld() {
  if (!existsSync(OLD_FILE) || migrateState(OLD_FILE, FILE)) return;
  try { appendFileSync(FILE, readFileSync(OLD_FILE, "utf8"), { mode: 0o600 }); unlinkSync(OLD_FILE); } catch {}
}

export type Event =
  | "opened" | "accepted" | "auto-accepted" | "declined" | "closed"
  | "held" | "released" | "discarded"
  | "key-pinned" | "key-rejected" | "envelope-dropped"
  | "trust";

/** The tags lines written up to 0.10 carry. `read` shows them with the English ones. */
const OLD_EVENTS: Record<string, Event> = {
  abierto: "opened", aceptado: "accepted", "aceptado-solo": "auto-accepted", rechazado: "declined", cerrado: "closed",
  retenido: "held", soltado: "released", descartado: "discarded",
  "clave-fijada": "key-pinned", "clave-rechazada": "key-rejected", "sobre-descartado": "envelope-dropped",
  confianza: "trust",
};

/** One line: when, what, which spoochie, and who. The detail is short and carries no
 *  message text. Never throws: nobody wants a log that breaks the flow. */
export function record(event: Event, id: string, who: string, detail = "") {
  try {
    ensureDirs();
    adoptOld();
    const line = [new Date().toISOString(), event, id, who.replace(/\t/g, " "), detail.replace(/[\t\n]/g, " ").slice(0, 200)].join("\t") + "\n";
    appendFileSync(FILE, line);
    chmodSync(FILE, 0o600);
  } catch {}
}

export type Line = { at: string; event: string; id: string; who: string; detail: string };

export function read(n = 50, text?: string): Line[] {
  if (text === undefined) adoptOld();
  const raw = text ?? (existsSync(FILE) ? readFileSync(FILE, "utf8") : "");
  return raw.split("\n").filter(Boolean).slice(-n).map(l => {
    const [at, event, id, who, detail] = l.split("\t");
    return { at: at ?? "", event: OLD_EVENTS[event ?? ""] ?? event ?? "", id: id ?? "", who: who ?? "", detail: detail ?? "" };
  });
}
