# The spoochie envelope

This is what travels between two machines. It is written down so something other than
Claude Code can speak it, and so that a change to it is a change to a document and not
just to a struct.

Protocol version: **1** (`src/protocol.ts`). Everything below is version 1.

## The rule about versions, first

An envelope carries `v`. A receiver that sees a `v` **higher** than its own does not
deliver the message: it says so in the thread, names the sender's app version, and tells
the person to update. It does not try to interpret it.

That is deliberate. A newer envelope may carry a field that *narrows* what the message
is allowed to do; a receiver that ignored it would deliver the text without the part
that fences it. An envelope with no `v` predates the field and is treated as 1.

Since spoochie ships as a binary pinned to a plugin version, two machines on different
versions is the normal case for weeks after a release, not an edge case.

This holds on both transports. It did not: over Nostr the envelope was dropped before
anything could say so, which is worse than either branch of the rule, because the sender
sees it delivered.

## Shape

```jsonc
{
  "v": 1,                       // protocol version
  "id": "k7f",                  // thread id; [A-Za-z0-9_-], validated on receipt
  "kind": "invite",             // invite | msg | accept | close | notice | hola | rota | file | grupo
  "from": "U0EDU001",           // sender: Slack user id, or "nostr:<pubkey>"
  "to": "U0SAM001",             // recipient; empty on a "hola"
  "ts": 1789012345,             // seconds since epoch, set by the signer
  "sv": 2,                      // signature version
  "app": "0.9.9",               // sender's spoochie version
  "subject": "the modal breaks",
  "fromName": "Edu",
  "via": "codex-mcp-client",   // since 0.11, invite only: the asker's agent, when it is not Claude Code
  "kindOfMsg": "text",          // text | patch | branch
  "context": { "branch": "fix/modal", "sha": "…", "files": ["src/modal.tsx"] },
  "thread": { "channel": "C0…", "ts": "1789012345.000100" },
  "pk": "<base64 SPKI ed25519 public key>",
  "sig": "<base64 signature>"
}
```

Four wire names are Spanish: the kinds `hola`, `rota` and `grupo`, the id `aviso` on a
bare DM notice, and the rotation's `pkNueva` field. They stay as they are for every 0.9.x
and 0.10 peer until protocol v2. Senders keep writing them; receivers newer than 0.10.0
also accept `hello`, `rotate`, `group` and `newPk`, so v2 can switch names without breaking
anyone who has updated.

The message **text** is not in the envelope. On Slack it is the message body; on Nostr it
is the sealed rumor's `content`. The envelope is metadata plus a signature over both.

## The signature

Signature version 2 (spoochie 0.9.9 and later). Ed25519 over these bytes:

```
JSON.stringify([
  2,
  id,
  kind,
  from,
  to ?? "",
  ts ?? 0,
  app ?? "",
  subject ?? "",
  thread ? `${thread.channel}/${thread.ts}` : "",
  kindOfMsg ?? "",
  sha256(canon(text)),        // hex
])
```

A fixed order, every field present even when empty, so two different envelopes cannot
produce the same bytes. `kindOfMsg` is in there because it decides whether the guardian
reads the message at all, so leaving it outside meant one unsigned word could switch the
guardian off for that message. `canon()` (`src/signing.ts`) undoes what Slack does to text in
transit: CRLF to LF, `&amp;`/`&lt;`/`&gt;` back to characters, `<url|label>` to `label`,
trimmed. Without that, a signature made before posting would not verify after.

Version 1 signed only `id`, `kind`, `from` and the text hash. It still verifies, and is
labelled as old. Do not produce it.

### Two kinds act on their own

`accept` opens the tunnel and starts the side Claude. `close` closes the spoochie and
purges what it stored. Nobody reads them; they just happen. So for those two, "not
rejected" is not enough: they need a signature that verifies. An unsigned envelope from
an id with no pinned key is still delivered **as a message**, labelled unsigned, because
a person reads it and sees the label. As an `accept` or a `close` it is dropped and said
in the thread.

A version 1 signature is not enough either: it covers neither the timestamp nor the
recipient, so one stays valid forever and in any thread. That costs no compatibility,
because 0.9.8 signed only invitations and messages, never an accept or a close.

That breaks accept and close over Slack with machines older than 0.9.9, which send them
unsigned. The fallbacks are unchanged: accept in the notification or by writing in the
thread, and a tunnel dies on its own after 10 minutes of silence.

`notice` carries no signature. It does nothing on arrival, and signing it would mean
signing the ones the *receiver* posts into the thread ("is looking at their code"), which
have no owner there.

### What a receiver checks, in order

1. `v` is understood (above), or the message is not delivered.
2. `sig` and `pk` present. **Absent, and the sender's key is already pinned: rejected.**
   Absent from an id with no pinned key: delivered, labelled unsigned.
3. The signature verifies over the bytes above.
4. `ts` is within **24 hours** either way. Outside: rejected as stale. A correctly signed
   envelope someone kept and replayed is not a message that arrived late.
5. `to`, when non-empty, is the receiver. Otherwise: rejected as addressed to someone
   else.
6. `pk` equals the key pinned for `from`. First key ever seen for an id **that is already
   in your contacts** is pinned, SSH-style. An id that is not in your contacts is
   rejected: nobody invited them and they invited nobody.

## What the receiver does not take from the envelope

Three fields ride outside the signature and are read by a person or fed to the side
Claude, so the receiver does not take them at face value:

- **The display name.** `fromName` is not signed, so a correctly signed envelope could be
  shown under any name, and that name is the first thing the notification says. It comes
  from your own address book instead; the envelope's name is the last resort, for an id
  that is somehow not in it.
- **The subject.** One line, 200 characters.
- **The context.** Branch on one line of 80, `sha` only when it really is hex, and twelve
  file names of 120 characters with no line breaks. The file names are printed into the
  side Claude's first turn, so an unbounded one writes whatever it likes there.
- **The agent.** `via` is whatever the asker's MCP client called itself. The receiver
  keeps letters, digits, space, dot, dash and underscore, 24 characters, and shows it as
  "Ana is calling, through codex-mcp-client". It says which software asks, never who.

The same goes for a close reason coming from the other machine: one line, 120
characters, no brackets, because it is said inside the receiving session and a close is a
notice, which the guardian never reads.

## Trust and keys

- A person has an ed25519 key pair (signing, above) and a secp256k1 Nostr key pair
  (transport). Both are created on join.
- An invitation is base64url JSON carrying **public** keys, relays, the newcomer's Slack
  id and name, a team name, and a single-use nonce. Never a secret; there is no flag to
  put one in. Since 0.10 it also carries `"c": 1`: the inviter holds a 6-digit
  verification code for it, said to the newcomer by another channel and never written in
  the invitation, and `join` refuses to run without it. An unredeemed invitation expires
  after 30 days, or after 72 hours if it carries a group, because redeeming that one puts
  a key in every member's contacts.
- `kind: "hola"` announces a Nostr key. Over Nostr it is only accepted with the nonce of
  an invitation you issued, bound to what you wrote when inviting. Over Slack it must be
  signed with the ed25519 key already pinned for that id. Since 0.10 a hola over Nostr
  also carries `spk`, the sender's ed25519 public key (base64 SPKI), so an admin who let
  them into a group has a key to list next to their name. A hola without it still joins,
  as a direct contact and out of the group.
- Since 0.10 a hola over Nostr carries `code`, the invitation's verification code, as
  six digits. The hola is gift-wrapped to the inviter's key, so only they read it. When
  the invitation was issued with a code, the hola must carry the same one (compared in
  constant time) or it is refused and the nonce stays unspent, so the real newcomer can
  still join. Each wrong code counts against that invitation; the third deletes it, which
  leaves a guesser 3 chances in a million. A hola with no `code` at all is refused
  without counting (a joiner older than 0.10). Invitations recorded before 0.10 have no
  code and work as before. The code never appears in a log or in `strangers.json`.
- `kind: "rota"` announces a **new** ed25519 key, signed with the old one; the signed
  text is the new public key. A contact with no pinned key cannot rotate.
- A key already in your contacts is never replaced by a hola. Only by a rotation, or by
  hand (`spoochie contacts --forget-key`).

## Groups

A group is a member list signed by one of its admins. Joining one makes every member
your contact, and nothing else: each spoochie still needs the receiver's yes. One admin,
the owner (the creator, until they hand it on), is the only one who can remove or
demote another admin, so a second admin's stolen key cannot take the group.

`kind: "grupo"` carries a roster, over Nostr only. The envelope `id` is the group id and
the text is the roster as JSON:

```jsonc
{
  "id": "q3V…",                 // 16 random bytes, base64url
  "name": "equipo",             // lowercase letters, digits, - and _
  "v": 7,                       // bumped by every change
  "owner": "<nostr hex pk>",    // always an admin
  "admins": ["<nostr hex pk>"], // always members too
  "members": [{ "np": "<nostr hex pk>", "pk": "<ed25519 SPKI base64>", "name": "Bea", "r": ["wss://…"] }],
  "by": "<nostr hex pk of the admin who signed>",
  "sig": "<ed25519 signature, base64>"
}
```

The signature is the `by` admin's ed25519 key over

```
JSON.stringify(["spoochie-group", 2, id, name, v, owner, admins.sorted,
                members.sortedBy(np).map(m => [m.np, m.pk, m.name, m.r ?? []]), by])
```

A receiver accepts a roster only when all of these hold:

1. `by` is the Nostr key that sealed it.
2. `by` is an admin of the roster it already holds for that id, or, holding none, the
   admin named by the invite it joined with.
3. `sig` verifies with the ed25519 key pinned in its contacts for `by`. A key that
   is not pinned is not good enough.
4. Against the roster it holds (`groups.ts: breaks`), the same rules the admin's own
   CLI applies before signing:
   - `owner` is an admin and a member.
   - `owner` changes only when `by` is the held owner, and only to a held admin.
   - When `by` is not the held owner, every held admin other than `by` is still an
     admin. An admin may drop themselves; only the owner drops anyone else.
5. `v` is higher than the one held. With equal `v` and different content, the larger
   `sig` wins, so two admins editing at once converge. Rule 4 runs first: a roster
   that wins the tie must still be one its signer was allowed to make.
6. At most 100 members, names one line of 60, relays `wss://` URLs, 8 per member.

Rule 4 compares with the roster held, which can be older than the one the new roster was
made from. A member who missed the version where the owner removed an admin refuses the
next roster another admin signs, and catches up with the next one the owner signs. Rule 2
already behaved that way for a missed new admin.

A `grupo` from a key not in the contacts is dropped without an answer. A receiver older
than 0.10 finds no thread with that id and drops it too, which is right: it cannot use a
group. So the protocol version stays 1.

An admin sends the roster to every member of the old and the new list after each change,
and resends the current one to each member at most once a day, for anyone who was
offline longer than the relays keep an envelope.

Size, measured: a roster of 100 members with three relays each is 28 KB of JSON and a
66 KB wrap; with the seven default relays each (0.11), 33 KB and a 75 KB wrap. A roster
passes 128 KB per event at about 200 members with three relays each. A member entry
carries at most 8 relays. On 2026-12-01 offchain.pub and nostr.bitcoiner.social refused
any event over about 4.4 KB from a key outside their web of trust, which a roster of three
already is; relay.nos.social took 130 KB.

## Transports

**Nostr** (default when both sides have a key). NIP-59 gift wrap: the rumor holds the
text and the `sp` tag with the envelope; sealed and wrapped with NIP-44 to the
recipient's key, published to the sender's relays. Wrap kind `1059`, filtered by the `p`
tag. The relay sees an encrypted blob addressed to a pubkey and nothing else. Files
travel as 20 KB chunks, one envelope each.

**Slack**. The envelope rides in `metadata.event_payload` of the message; the text is the
message body. Anyone holding the bot token can post as anyone, which is exactly why the
signature exists.

## Limits on how many, not just how big

One person can hold at most **five** unanswered spoochies on your machine; further
invitations are refused and said so. The receiver shows **one** notification at a time
and queues the rest. Both exist because twenty-five envelopes in a row from one contact
produced twenty-five threads and twenty-five modal windows at once, and the fast way out
of a stack of modal windows is to hammer Return, which is the accept button.

## Limits

A message is capped, a patch is capped, and a patch that does not fit is **refused when
sent** rather than truncated (the sender is told to use a branch). Files: 10 MB.
Downloads cannot escape the spool: `../` in a name or id is rejected, and a thread id
from an envelope is validated on receipt and sanitised again on write.

## What the envelope deliberately does not carry

The auto-attached context is branch, SHA and up to 12 changed file **names**. Nothing
else is added automatically. Attaching more is convenient right up to the day a `.env`
slips into an envelope.
