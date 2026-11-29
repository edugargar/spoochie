# Security

## Reporting a vulnerability

Open a [private security advisory](https://github.com/edugargar/spoochie/security/advisories/new)
on GitHub. Do not open a public issue for anything that could be exploited. You will get
an answer within a week; a fix for a confirmed problem ships as a patch release with a
CHANGELOG entry that credits you unless you ask otherwise.

## Supported versions

Only the latest release gets fixes. Every daemon checks the latest release once a day
and `spoochie doctor` says when you are behind. Envelopes carry the sender's version, so
a peer on an old version is visible on both sides.

## What the threat model covers

The README section "Security model" says what is checked and what is only true in
practice. In short:

- Between machines, the conversation is end-to-end encrypted (NIP-44) inside a gift
  wrap (NIP-59) signed by a one-time key. Relays see a recipient key and a fake date.
- Only contacts with a known key can reach you. An envelope from an unknown key is
  dropped without being opened further.
- A key enters your contact list only through your own invitation: the invitation
  carries a one-time nonce, the newcomer's hello (a `hola` envelope) must return it, and
  the key is bound to the id and name you wrote down when inviting, never to what the
  hello claims. A hello over Slack must be signed with the ed25519 key already pinned for
  that Slack id. A contact that already has a key never gets it replaced by any hello; the attempt
  is logged as rejected. Before 0.9.8 none of this held: anyone with your npub and a
  teammate's Slack id could put their own key under that teammate's name.
- On close, each side asks the relays to delete what it published and deletes locally.
- Keys and tokens live in `~/.claude/spoochie/config.json` with mode 0600, in a
  directory with mode 0700. `spoochie keychain on` (opt-in) moves the four secrets to the
  macOS keychain: the signing key, the Nostr key, the bot token and, since 0.10, your Slack
  webhook URL, which lets whoever holds it post in your Slack.
- **Invitations need a code that does not travel with them (0.10).** The line is a
  one-time credential, so whoever reads it first (a forwarded mail, a chat) used to join
  as the invited person. Now `invite` also prints a 6-digit code to say by another
  channel; it is never in the line, the mail or the printed text. The joiner's hello
  carries it inside the encryption and the inviter compares it in constant time. A wrong
  code does not spend the line, so the real person can still join after one bad try; the
  third wrong code deletes the invitation, which leaves a guesser 3 chances in a million.
  The cost: whoever reads the line can delete it with three wrong codes. They still cannot
  join, and the inviter gets a notice and makes a new one. A group invitation expires
  after 72 hours, a direct one after 30 days.
- **Groups (0.10).** A group is a member list signed with an admin's ed25519 key and sent
  sealed over Nostr. A machine accepts a new list only from an admin of the list it
  holds (or, the first time, the admin its invitation named), signed with the key it
  already pinned for that admin, with a higher version. Joining a group makes every member
  a contact and nothing more: each spoochie still needs the receiver's yes.
- **The owner (0.10).** Every group has one owner, its creator until handed on. Any admin
  can add members and admins and remove plain members; only the owner can remove or
  demote an admin, and the owner can never be removed. So one stolen admin key can add
  people to everyone's contacts, which every machine shows, but cannot take the group.
- An invitation is base64 JSON that anyone can decode. It carries public keys, a Slack
  id and a name, and never a token: `--con-slack`, which put one back, was removed in
  0.9.9. Before 0.9.7 every invitation carried the Slack bot token, and between 0.9.7
  and 0.9.8 that flag could. If one of those was pasted somewhere public, rotate the
  token in the Slack app. `join` drops a token it finds in an old invitation and says so.
- The side Claude runs in a fresh git worktree with a read-only tool allowlist. It
  cannot write to your checkout; it can read it, including files you would not share.
- Binaries are built by GitHub Actions from a tag and verified by SHA256 before they
  run. The hook refuses a binary whose checksum does not match.

- The daemon listens on a Unix socket inside `~/.claude/spoochie`, a directory with
  mode 0700. Any process running as your user can talk to it (open, say, close,
  reload); that is the same trust as your shell. The log in that directory records ids,
  names and close reasons, not message bodies.
- The invitation and the first envelope carry the branch name, the HEAD sha and up to
  twelve names of files changed in your checkout. Nothing else is attached on its own;
  `--files` is explicit.
- The guardian (on by default) sends each incoming remote message to Claude Haiku
  through your own Anthropic credentials to decide whether it asks your Claude to act.
  That text leaves your machine once more, to Anthropic. `spoochie config --guardian
  off` turns it off; `doctor` says which way it is set.

What it does not cover: a compromised relay can drop or delay messages (not read them),
and public relays see your IP, which key you write to, and when; a close asks the relays
to delete, and keeping it is theirs. There is no forward secrecy: a stolen Nostr key
reads whatever the relays still hold for it. The first signing key of a contact is
pinned on sight (TOFU); the invitation code, said by another channel, is what binds it to
the right person. A stolen owner key takes the group; a member who missed a list
converges at most a day later, when the admin's daemon resends it. A compromised
machine on either side has everything. The Slack path (for contacts
without a Nostr key) trusts Slack and everyone who holds the bot token, including the
first envelope from a Slack id nobody has heard from (its key is pinned on sight).

## Advisories

- **0.10.0** (2026-11-29). A stranger who knew your Nostr public key could get into your
  contacts without an invite or a code, by sending a join hello whose nonce was
  `constructor`, `toString` or another property every JavaScript object has: the invite
  lookup read Object's property and counted it as a live invite. A contact could also
  stop your daemon on demand with a group id of `constructor`. Both are in 0.9.11 and
  earlier. Update to 0.10.0 or later, then run `spoochie contacts` and remove anyone you
  did not invite with `spoochie forget @<name>`.
- **0.9.8** (2026-09-07). Key exchange accepted unauthenticated hello (`hola`) messages: over
  Nostr from any key claiming a Slack id, over Slack from anyone holding the bot
  token. An attacker could bind their key to a contact's name and receive that
  contact's spoochies, end-to-end encrypted to the wrong person. Fixed as described
  above. If you ran 0.9.0 to 0.9.7, run `spoochie doctor`: it lists each contact's key,
  and `spoochie contacts` shows when it was set; if in doubt, `spoochie contacts
  --forget-key <name>` and invite them again.
- **0.9.7** (2026-09-07). Invitations carried the Slack bot token in decodable base64.
  Rotate the token in the Slack app if an old invitation may have reached anyone
  outside the team.

## Verifying a release binary

The SessionStart hook downloads a binary only when Bun is not installed, and checks it
against the `SHA256SUMS` of the same release before running it. That catches a damaged
download, not a tampered release, because both files come from the same place.

From the first release after 0.10.1, every binary and `SHA256SUMS` carry a build provenance attestation,
signed through GitHub's OIDC token. It proves that this repository's release workflow
built the file from the tagged commit. To check one by hand:

```sh
gh attestation verify spoochie-darwin-arm64 --repo edugargar/spoochie
```

A file that did not come out of that workflow fails the check. An organization that
installs the binary itself (MDM, an internal mirror) should run this before rolling a
version out.

## What CI checks on every push

- Strict TypeScript (`bun run typecheck`) and Biome (`bun run lint`) over the source,
  scripts and tests.
- The test suite on Linux and macOS, including two real daemons talking over a
  directory that stands in for the relays, and on Linux the keychain against a real
  GNOME Keyring and the systemd unit through `systemd-analyze verify`.
- `scripts/leaks.ts`: no real Slack ids, tokens, private keys, 64-hex keys, or emails
  outside a short domain list, in the tree, in commit messages, or as author/committer.
  Plus a private word list (a repository secret) that this file will not reproduce.
- GitHub secret scanning with push protection is on for the repository.
