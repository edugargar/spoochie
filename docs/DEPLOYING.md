# Deploying spoochie in an organization

This guide is for whoever rolls spoochie out to a team: IT, platform, or the engineer who got asked. For what people do day to day, see [USAGE.md](USAGE.md). For why the design is safe enough to try, see [SECURITY-MODEL.md](SECURITY-MODEL.md).

## What each machine needs

- **Claude Code, logged in.** The daemon runs `claude -p` for the topic watcher and for the read-only Claude that answers. If the login expires, incoming messages wait (the watcher fails closed) and `spoochie doctor` says why.
- **macOS or Linux.** On macOS the daemon is a LaunchAgent. On Linux it is a systemd user service. Without a systemd user session (a container, WSL without systemd) the daemon still runs, but it is started by the first Claude Code session and stops with the machine.
- **Outbound WebSocket (wss, port 443) to the relays.** Either the seven public defaults, or your own.
- **Nothing else.** Bun is optional. Without it, the first session downloads a self-contained binary from this repository's releases and checks its SHA-256.

No server of ours is involved, and there are no accounts. Each person's identity is a key pair created on their machine.

## Rollout

1. **Decide on relays.** The public defaults work. A relay sees only encrypted events, who receives them and when. To keep even that inside your network, run two relays of your own. Any NIP-01 relay that accepts kind 1059 events of at least 128 KB will do.
2. **Install the policy file** on every machine, if you want your relays or want the topic watcher kept on. See [CONFIGURATION.md](CONFIGURATION.md#organization-policy):
   - macOS: `/Library/Application Support/spoochie/policy.json`
   - Linux: `/etc/spoochie/policy.json`

   Do this before people start inviting each other. Two people only meet if they share a relay.
3. **Install the plugin.** Each person runs these in Claude Code, or you predeploy them through Claude Code's managed settings:

   ```
   /plugin marketplace add edugargar/spoochie
   /plugin install spoochie@edugargar
   ```

4. **Connect people.** Someone runs `spoochie group create <team>` and `spoochie invite --group <team> --name <person>` for each person. Each invite comes with a 6-digit code, which goes to the person through a second channel. The person pastes the invite with `/spoochie:join`. Once they are in, every member of the group is everyone's contact.
5. **Check.** `spoochie doctor` on any machine lists the daemon, the service, the policy in force, the relays, Claude's login and every contact's key.

On Linux servers, run `loginctl enable-linger <user>` once so the daemon keeps running after the person logs out.

## To fork instead

To ship your own plugin and binaries from your own repository, see [for-your-company.md](for-your-company.md#fork-it-your-plugin-your-releases). Before rolling out a binary, check its build provenance with `gh attestation verify` (see [SECURITY.md](../SECURITY.md#verifying-a-release-binary)).

## Updating

The daemon checks GitHub for a newer release every six hours and says so in `doctor`. To update, run `/plugin update spoochie@edugargar` and restart a Claude Code session. The new session replaces the daemon. A daemon never downgrades itself because of an older session. Two versions apart still talk to each other: CI runs the latest release against the code being merged.

## Uninstalling

The order matters, because a Claude Code session with the plugin starts the daemon again.

1. In Claude Code, run `/plugin uninstall spoochie@edugargar`, then close every session.
2. Stop and remove the service:
   - macOS:

     ```sh
     launchctl bootout gui/$(id -u)/dev.spoochie.spoochied
     rm ~/Library/LaunchAgents/dev.spoochie.spoochied.plist
     ```

   - Linux:

     ```sh
     systemctl --user disable --now spoochie.service
     rm ~/.config/systemd/user/spoochie.service
     ```

3. If secrets were moved to the keychain with `spoochie keychain on`, run `spoochie keychain off` first (it puts them back in the file). Or delete the `spoochie` entries from the keychain or Secret Service.
4. `~/.claude/spoochie` holds the keys, contacts and any open conversation. Deleting it is final: the person gets a new identity if they come back, and their contacts must invite them again.
5. Remove the policy file, if you installed one.
