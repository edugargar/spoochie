# Groups, and invites that do not need Slack

Date: 2026-10-10. Target version: 0.10.0.

## Why

Two things put Edu at the centre of every spoochie network today.

1. `spoochie invite --to` needs the Slack bot token to DM the newcomer, and only Edu holds it.
2. Contacts are pairwise. A newcomer knows only the person who invited them. Since everyone
   was invited by Edu, Kim cannot open a spoochie with Bea.

Messages themselves already travel peer to peer over Nostr relays; they never pass through
Edu. What has to change is how people get in and how they come to know each other.

A third, smaller one: the Slack notice for a spoochie over Nostr is sent by the *opener's*
bot (`daemon.ts`, `noticeDm`). Someone without a bot notifies nobody on Slack.

## Decisions taken with Edu

- Trust spreads through **groups**, like a WhatsApp group: joining one makes every member
  your contact.
- **Admins** add and remove members. The creator is the first admin and can name others,
  so one group need not hang off one person.
- The creator is the group's **owner**, and only the owner removes or demotes an admin.
  Without it, any admin could remove every other one, and win a same-version tie by
  re-signing until its signature sorted larger: one stolen admin key took the group. The
  owner can hand the group to another admin, and is then an admin like the rest.
- Invites are a **one-time line** sent by any channel; `--mail` opens the mail client
  prefilled. No mail service, no credential.
- Slack becomes an **optional notifier per person**: your own daemon tells your own Slack
  through your own incoming webhook. Nobody uses anyone else's token.
- Spoochies stay **one to one**. Asking a whole group is a separate spec.

## Not changing

- Each spoochie still needs the receiver's yes. The guardian still reads every message.
  `auto <repo>` consent stays per person and per repo. Being in a group makes someone a
  contact; it grants nothing else.
- Existing contact ids (`U0…`) are not rewritten. New contacts are `nostr:<hex pk>`, as
  a Nostr-only invite already produces. Group members are matched by Nostr key first.
- Direct one-to-one invites (`spoochie invite` without `--group`) work as today, for
  anyone.
- The legacy Slack transport (pre-0.9 peers) is untouched.

## The group

Stored in `config.json` under `grupos`, keyed by group id (16 random bytes, base64url):

```jsonc
{
  "id": "q3V…",
  "name": "equipo",                 // typed as @equipo in commands, never as a spoochie target
  "v": 7,                           // version, bumped by every change
  "owner": "<nostr hex pk>",        // the creator, or whoever they handed it to
  "admins": ["<nostr hex pk>", …],
  "members": [
    { "np": "<nostr hex pk>", "pk": "<ed25519 spki b64>", "name": "Bea", "r": ["wss://…"] }
  ],
  "by": "<nostr hex pk of the admin who signed>",
  "sig": "<ed25519 signature, base64>"
}
```

Admins are always members, and the owner is always an admin. Members are sorted by `np`.
A roster without a valid `owner` does not parse.

### Signature

Ed25519, by the signing admin's key, over

```
JSON.stringify(["spoochie-group", 2, id, name, v, owner, admins.sorted, members.sorted.map(m => [m.np, m.pk, m.name, m.r ?? []]), by])
```

Version 2 since the owner went in. 0.10 is the first release with groups, so no version 1
roster exists in the wild and none is accepted.

### The owner (`groups.ts: breaks`)

Checked by the admin's own `change` before signing, with the reason as the error, and by
every receiver in `judge`, with the same reason. A new roster, against the one held:

- keeps `owner` an admin and a member;
- changes `owner` only if signed by the held owner, and only to someone already admin;
- if not signed by the held owner, keeps every held admin as admin, except the signer,
  who may step down.

Any admin can still add members, add admins, and remove members who are not admins.

### Accepting a roster (`groups.ts: acceptRoster`)

A roster `R` arrives, sealed over Nostr by key `from`. It is accepted when all hold:

1. `R.by === from`. The seal and the signature name the same admin.
2. The signer is an admin of the roster I already hold for that group, or, if I hold
   none, the admin that the invite I joined with named (`grupoPendiente`).
3. The signer's ed25519 key, as pinned in my contacts for `from`, verifies `sig`. A key
   not pinned is not good enough.
4. `breaks(current, R)` is null (above).
5. `R.v > current.v`. Equal version with different content: the one with the
   lexicographically larger `sig` wins, so two admins editing at once converge. Rule 4
   runs first, so the tie never hands a takeover to whoever signs last.
6. Shape limits: at most 100 members (measured: 200 with 3 relays each is a 131,585-byte wrap, over nos.lol's 128 KB), names one line of 60, relays wss URLs, 8 per member.

On accept, contacts are synced (below) and the roster replaces the old one.

Rules 2 and 4 judge against the roster held, which may be older than the one `R` was
made from. A member who missed the version where the owner removed an admin refuses the
next roster another admin signs, and stays on what it holds until the owner signs a new
one. Refusing is the safe side: accepting would let a stolen key skip a version to dodge
the rule.

### Syncing contacts (`groups.ts: syncContacts`)

For each member other than me:

- No contact with that Nostr key: add one, `id: nostr:<np>`, with `pk`, `npub`, relays.
- A contact with that key: keep it, refresh relays, pin `pk` if it had none. If it has a
  *different* ed25519 key, leave it and log the conflict (same rule as `bindKey`).
- Record the group on the contact: `grupos: [id, …]`.

For each contact that was in the old roster and not in the new one: remove the group
from its `grupos`. If that empties it and the contact has no `directo: true` (made by a
direct invite or join), the contact is deleted. Contacts made before 0.10 count as
`directo`.

If I am not in the new roster, I was removed: the group is deleted and the same sweep runs.

## Invites

`spoochie invite [--group <name>] [--name Ana] [--mail ana@example.com]`

- `--group` only for an admin of that group. The pending invite records the group id.
- The line carries what it carries today (inviter's public keys and relays, nonce,
  newcomer's name) plus `g: { id, name }`. Still no secret.
- `--mail` runs `open mailto:` with a subject and a body holding the install steps and
  the join line. Without it, the text is printed to send by any channel.
- `--to U…` (Slack DM through your own bot) stays for whoever has one configured.
  `--to <email>` now means `--mail`.

`spoochie join <line>`: as today, plus `grupoPendiente = { id, name, admin: <np> }` when
the line carries `g`. The hello gains `spk`, the joiner's ed25519 public key: without it the admin has no signing key to list. A joiner older than 0.10 sends none and stays a direct contact, outside the group.

When an admin's daemon accepts a hello whose nonce carried a group, it adds the newcomer
to that roster, bumps `v`, signs, and sends the roster to **every** member, the newcomer
included. Contacts made this way get `directo: true` only on the admin and the newcomer
(they did meet through an invite).

## Transport

New envelope kind `grupo`, over Nostr only, with the roster JSON as the text. Protocol
version stays 1: an older receiver loads no thread with that id and drops it, which is
the right outcome (it cannot use a group anyway).

The admin's daemon resends the current roster to each member at most once a day
(`hellos.ts` style), so a member who was offline past the relays' retention still
converges.

## Commands

```
spoochie group create <name>
spoochie group list                         # groups, version, members, admins, owner
spoochie group remove <name> @person        # admin only; an admin, only the owner
spoochie group admin <name> @person [--off] # admin only; --off on another admin, only the owner
spoochie group owner <name> @person         # owner only, to an admin; the old owner stays admin
spoochie group leave <name>                 # local: deletes the group and sweeps contacts
```

`spoochie contacts` shows each contact's groups.

## Slack as a per-person notifier

`config.avisos.slackWebhook`: an incoming webhook URL of your own. Set with
`spoochie slack webhook <url>`. When an incoming spoochie reaches the notice step
(the same point that raises the macOS notice), the daemon also posts one line there:
who, subject, and "answer in the notice on your Mac". No subject when the guardian held it.

The opener no longer sends `noticeDm` to a recipient over Nostr. Whoever wants Slack
notices sets their own webhook.

## Testing

- `tests/groups.test.ts`: sign/verify, every acceptance rule above, sync and sweep,
  removal of me, concurrent equal versions.
- `tests/join.test.ts`, `tests/keys.test.ts`: invite with `g`, pending group, hello with a
  group nonce.
- `tests/two-machines-nostr.test.ts` style, three daemons on a `filePool`: Edu creates a
  group, invites Kim and Bea, Kim opens a spoochie with Bea and it arrives.
- The real test (`scripts/real-test.ts`), with screenshots, before pushing.
