import { expect, test } from "bun:test";
import { deadline } from "./wait.ts";

test("a contact name already taken by another id is not overwritten: it gets a suffix", async () => {
  const Cfg = await import("../src/config.ts");
  const c: any = { guardian: false, transcript: false, contacts: {} };
  Cfg.addContact(c, { id: "U_EDU_REAL", name: "Edu", pk: "pk-real" });
  Cfg.addContact(c, { id: "U_IMPOSTOR", name: "Edu", pk: "pk-other" });
  expect(Cfg.contact(c, "edu")!.id).toBe("U_EDU_REAL");
  expect(Cfg.contact(c, "edu")!.pk).toBe("pk-real");
  expect(Cfg.contactById(c, "U_IMPOSTOR")!.name).toBe("Edu");
  expect(Object.keys(c.contacts)).toContain("edu-stor");
  // The same id with another name does get renamed, without duplicating.
  Cfg.addContact(c, { id: "U_EDU_REAL", name: "Eduardo" });
  expect(Cfg.contact(c, "eduardo")!.pk).toBe("pk-real");
  expect(Cfg.contact(c, "edu")).toBeNull();
});

/**
 * The worst thing in here needs no attacker: dying halfway through a write is enough.
 *
 * `save` used to truncate and write, so a SIGKILL, a power cut or the OOM killer left the
 * file half written. Probe: with the file cut in half, `load` returned the default config
 * without a word (signing key: none, contacts: empty) and the next `save` wrote over it.
 * The signing key, the Nostr key, the bot token and every contact were lost, silently and
 * for good.
 */
test("a half-written config does not take your keys or your contacts with it", async () => {
  const Cfg = await import("../src/config.ts");
  const { writeFileSync, readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { ROOT } = await import("../src/paths.ts");
  const F = join(ROOT, "config.json");

  const c = Cfg.load();
  c.human = "Edu";
  c.keys = { pub: "PUB", priv: "PRIV-DE-FIRMA" } as any;
  Cfg.addContact(c, { id: "U_ATOM", name: "Sam", pk: "PK-DE-SAM" } as any);
  Cfg.save(c);
  Cfg.save(Cfg.load());            // a second one so the backup exists

  // What a process killed halfway through a write leaves behind.
  const whole = readFileSync(F, "utf8");
  writeFileSync(F, whole.slice(0, Math.floor(whole.length / 2)));

  const d = Cfg.load();
  expect(d.human).toBe("Edu");
  expect(d.keys?.priv).toBe("PRIV-DE-FIRMA");
  expect(Cfg.contactById(d, "U_ATOM")?.name).toBe("Sam");
  expect(Cfg.unreadableConfig()).toBe(false);

  // And if there is no backup either, it says so and does NOT write over it: turning
  // "cannot read it" into "it does not exist" is losing the three keys for good.
  writeFileSync(`${F}.bak`, "{ this one neither");
  const e = Cfg.load();
  expect(Cfg.unreadableConfig()).toBe(true);
  const before = readFileSync(F, "utf8");
  Cfg.save(e);
  expect(readFileSync(F, "utf8")).toBe(before);
  expect(existsSync(`${F}.new`)).toBe(false);

  // Put it back as it was for the other tests in the file.
  writeFileSync(F, whole);
  Cfg.forgetBroken();
  expect(Cfg.load().human).toBe("Edu");
});

/**
 * Two processes saving the config at once.
 *
 * The daemon records a contact on every incoming message (`touchContact`) and pins keys;
 * the CLI writes in `join`, `contacts`, `trust`, `rotate` and `forget`. Both do
 * read-modify-save on the whole file, so the last one to save erased the other's work.
 * Measured with two real processes: only one of the two contacts was left, so a freshly
 * pinned key (or your own, just created by `join`) disappeared without a word.
 *
 * It has to be two processes: inside one, both `load` calls share the same state and the
 * race does not exist.
 */
test("two processes saving at once do not erase each other's contact", async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "sp-race-"));
  const root = join(import.meta.dir, "..");
  const script = join(home, "one.ts");
  writeFileSync(script, `
const Cfg = await import(${JSON.stringify(join(root, "src", "config.ts"))});
const c = Cfg.load();
await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS)));
Cfg.addContact(c, { id: process.env.ID, name: process.env.NAME, pk: "PK-" + process.env.NAME });
Cfg.save(c);
`);
  const env = { ...process.env, SPOOCHIE_HOME: home };
  Bun.spawnSync(["bun", "-e", `const C = await import(${JSON.stringify(join(root, "src", "config.ts"))}); const c = C.load(); c.human = "Edu"; C.save(c);`], { env, cwd: root });

  // A reads, B reads, B saves, A saves on top: the case that lost B.
  const a = Bun.spawn(["bun", "run", script], { env: { ...env, ID: "U_CA", NAME: "Ana", WAIT_MS: "400" }, cwd: root });
  const b = Bun.spawn(["bun", "run", script], { env: { ...env, ID: "U_CB", NAME: "Bea", WAIT_MS: "200" }, cwd: root });
  await Promise.all([a.exited, b.exited]);

  const end = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  expect(Object.keys(end.contacts ?? {}).sort()).toEqual(["ana", "bea"]);
  // And neither key got lost on the way.
  expect(end.contacts.ana.pk).toBe("PK-Ana");
  expect(end.contacts.bea.pk).toBe("PK-Bea");
}, deadline(20_000));

/**
 * What is kept is what appeared while we had our copy in hand, not everything on disk:
 * otherwise `spoochie forget` would never forget.
 */
test("forget still forgets even if another process wrote in between", async () => {
  const Cfg = await import("../src/config.ts");
  const c = Cfg.load();
  Cfg.addContact(c, { id: "U_GONE", name: "Forgettable", pk: "PK" } as any);
  Cfg.save(c);

  const d = Cfg.load();
  delete d.contacts!["forgettable"];
  Cfg.save(d);
  expect(Cfg.contactById(Cfg.load(), "U_GONE")).toBeNull();
});

test("a stale copy does not bring back an invite the daemon killed, nor lower its wrong-code count", async () => {
  // The daemon counts wrong verification codes and deletes the invite at the third. A CLI
  // that read before that and saves after used to put the invite back with tries 0: three
  // more guesses for the attacker every time the person ran a command.
  const Cfg = await import("../src/config.ts");
  const { writeFileSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { ROOT } = await import("../src/paths.ts");
  const F = join(ROOT, "config.json");
  Cfg.forgetBroken();
  const c = Cfg.load();
  c.invites = { killed: { name: "Ana", at: Date.now(), code: "111111", tries: 2 }, counted: { name: "Bea", at: Date.now(), code: "222222", tries: 0 } };
  Cfg.save(c);
  const cli = Cfg.load();                       // the CLI's copy, read now
  // Meanwhile the daemon: a third wrong code for Ana deletes hers, one wrong code for Bea.
  const disk = JSON.parse(readFileSync(F, "utf8"));
  delete disk.invites.killed;
  disk.invites.counted.tries = 1;
  writeFileSync(F, JSON.stringify(disk));
  cli.human = "Edu";                            // the CLI changes something unrelated and saves
  Cfg.save(cli);
  const after = JSON.parse(readFileSync(F, "utf8"));
  expect(after.invites.killed).toBeUndefined();
  expect(after.invites.counted.tries).toBe(1);
  expect(after.human).toBe("Edu");
});

/**
 * Up to 0.10 the keys in config.json were Spanish. A file written then has to load with
 * nothing lost, and the next save writes only the English names.
 */
test("a config.json from 0.10, with its Spanish keys, loads whole and saves in English", async () => {
  const Cfg = await import("../src/config.ts");
  const { writeFileSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { ROOT } = await import("../src/paths.ts");
  const F = join(ROOT, "config.json");
  const old = {
    human: "Edu", guardian: false, transcript: false,
    aparte: false, aparteCopia: false, borrarAlCerrar: false, transporte: "slack",
    avisos: { slackWebhook: "https://hooks.slack.com/services/T/B/X" },
    invitaciones: { n1: { name: "Sam", at: 5, grupo: "g1", code: "123456", tries: 1 } },
    grupos: { g1: { id: "g1", name: "team", v: 3, owner: "o", admins: [], members: [], by: "o", sig: "s" } },
    grupoPendiente: { g2: { name: "other", admin: "a", at: 7 } },
    contacts: { sam: { id: "U_SAM", name: "Sam", nivel: "alto", visto: 99, directo: true, grupos: ["g1"], auto: ["repo"] } },
    slack: { userId: "U_EDU", pollMs: 4000, hilos: "canal", canal: "C_SPOOCHIE" },
  };
  writeFileSync(F, JSON.stringify(old), { mode: 0o600 });
  const c = Cfg.load();
  expect(c.aside).toBe(false);
  expect(c.asideCopy).toBe(false);
  expect(c.eraseOnClose).toBe(false);
  expect(c.transport).toBe("slack");
  expect(c.notices?.slackWebhook).toBe("https://hooks.slack.com/services/T/B/X");
  expect(c.invites?.n1).toEqual({ name: "Sam", at: 5, group: "g1", code: "123456", tries: 1 });
  expect(c.groups?.g1?.v).toBe(3);
  expect(c.pendingGroups?.g2).toEqual({ name: "other", admin: "a", at: 7 });
  expect(c.contacts?.sam).toEqual({ id: "U_SAM", name: "Sam", level: "high", lastSeen: 99, direct: true, groups: ["g1"], auto: ["repo"] });
  expect(c.slack?.threads).toBe("channel");
  expect(c.slack?.channel).toBe("C_SPOOCHIE");

  Cfg.save(c);
  const text = readFileSync(F, "utf8");
  for (const k of ["aparte", "borrarAlCerrar", "avisos", "invitaciones", "grupo", "transporte", "nivel", "visto", "directo", "hilos", "canal", "alto"]) {
    expect(text).not.toContain(`"${k}`);
  }
  expect(JSON.parse(text).slack.threads).toBe("channel");
});

test("what a 0.10 process saved meanwhile, under the Spanish names, is kept by the next save", async () => {
  const Cfg = await import("../src/config.ts");
  const { writeFileSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { ROOT } = await import("../src/paths.ts");
  const F = join(ROOT, "config.json");
  writeFileSync(F, JSON.stringify({ human: "Edu", contacts: {}, invites: {} }), { mode: 0o600 });
  const c = Cfg.load();
  // A daemon one version older adds an invite and a contact, in its own key names.
  writeFileSync(F, JSON.stringify({ human: "Edu", contacts: { bea: { id: "U_BEA", name: "Bea" } }, invitaciones: { n9: { name: "Bea", at: 1 } } }), { mode: 0o600 });
  c.human = "Eduardo";
  Cfg.save(c);
  const saved = JSON.parse(readFileSync(F, "utf8"));
  expect(saved.human).toBe("Eduardo");
  expect(saved.contacts.bea.id).toBe("U_BEA");
  expect(saved.invites.n9.name).toBe("Bea");
  expect(saved.invitaciones).toBeUndefined();
});

test("0.10's keychain marker \"@llavero\" reads as \"@keychain\", and a real secret is left alone", async () => {
  const { fromOlderConfig } = await import("../src/config.ts");
  const c = fromOlderConfig({
    keys: { pub: "P", priv: "@llavero" }, nostr: { sk: "@llavero", pk: "p" },
    slack: { userId: "U", pollMs: 1, botToken: "@llavero" }, avisos: { slackWebhook: "@llavero" },
  });
  expect([c.keys.priv, c.nostr.sk, c.slack.botToken, c.notices.slackWebhook]).toEqual(["@keychain", "@keychain", "@keychain", "@keychain"]);
  expect(fromOlderConfig({ keys: { pub: "P", priv: "MC4CAQAwBQYDK2VwBCIEI" } }).keys.priv).toBe("MC4CAQAwBQYDK2VwBCIEI");
});
