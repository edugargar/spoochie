/**
 * Reading state files written by an older spoochie.
 *
 * Up to 0.10 the keys in config.json, threads/*.json and the other files under
 * SPOOCHIE_HOME had Spanish names. They are English now. Loading moves an old key to
 * its new name, and saving writes only the new one, so a file is upgraded the first
 * time it is saved and nothing in it is lost.
 */

/** Moves `o[old]` to `o[now]`. If both are there the new one wins: it was written later,
 *  by this version. `values` translates a stored value that also changed name. */
export function renameKey(o: unknown, old: string, now: string, values?: Record<string, unknown>) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return;
  const r = o as Record<string, unknown>;
  if (Object.hasOwn(r, old)) {
    if (!Object.hasOwn(r, now)) r[now] = r[old];
    delete r[old];
  }
  if (values) renameValue(r, now, values);
}

/** Translates `o[key]` if it holds one of the old values. */
export function renameValue(o: unknown, key: string, values: Record<string, unknown>) {
  if (!o || typeof o !== "object") return;
  const r = o as Record<string, unknown>;
  const v = r[key];
  if (typeof v === "string" && Object.hasOwn(values, v)) r[key] = values[v];
}

/** `renameKey` for several keys at once, as `{ old: new }`. */
export function renameKeys(o: unknown, names: Record<string, string>) {
  for (const [old, now] of Object.entries(names)) renameKey(o, old, now);
}

/** Each value of a map (`{ id: entry }`), when it is an object. */
export function eachEntry(map: unknown, fn: (entry: Record<string, unknown>) => void) {
  if (!map || typeof map !== "object") return;
  for (const v of Object.values(map as Record<string, unknown>)) if (v && typeof v === "object" && !Array.isArray(v)) fn(v as Record<string, unknown>);
}
