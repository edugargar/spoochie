/** A request from the CLI to the daemon of the same machine. */
export type Req = { op: string; [k: string]: any };

/** Right after an update the CLI and the daemon can be one version apart. A 0.10 CLI
 *  sends the Spanish op and field names; the daemon reads them as the English ones. */
const OLD_OPS: Record<string, string> = { olvidar: "forget", "close-grupo": "close-group" };
const OLD_FIELDS: Record<string, string> = { quien: "who", motivo: "reason", seguir: "follow", grupo: "group", aqui: "here" };

export function fromOlderCli(req: Req): Req {
  const r: Req = { ...req, op: OLD_OPS[req.op] ?? req.op };
  for (const [old, now] of Object.entries(OLD_FIELDS)) if (old in r) { if (!(now in r)) r[now] = r[old]; delete r[old]; }
  return r;
}
