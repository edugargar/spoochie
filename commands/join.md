---
description: Join spoochie with the invitation a teammate sent you
---

The user is joining spoochie. They pasted the invite a teammate sent them. Do this, in
order, and tell them the result in two or three sentences.

`spoochie` = `sh ${CLAUDE_PLUGIN_ROOT}/bin/spoochie`

## What they pasted

$ARGUMENTS

## Steps

1. Nothing needs installing: `spoochie` runs with the binary the startup hook downloaded
   and verified (or with Bun if they already have it). Do NOT ask them to install Bun. If
   the step 2 command fails with "neither the verified binary nor Bun is available", the
   session started without the hook: tell them to restart Claude Code and paste the
   invite again. Only if, after restarting, the hook says it could not download the
   binary is Bun the alternative (`curl -fsSL https://bun.sh/install | bash`).
2. `spoochie join <what they pasted, whole, as is>`. The command cleans up whatever is
   extra on its own (the leading "spoochie join", mail or chat quotes, the plugin slash).
   The invite may have come by mail, chat or anything else; none of it needs Slack. Do
   not ask for a Slack id: `--user <U0..>` is optional and only adds Slack DMs from
   other people's bots.
3. If the invite was into a group, `join` says so: the group's member list arrives from
   its admin a little later, and then everyone in it is in their contacts
   (`spoochie group list` shows it once it is there). Nothing to do meanwhile.
4. `join` already runs the selftest at the end. If everything comes out `ok`, tell them
   they are in and that the first time someone opens a spoochie to them a notice shows
   on their Mac; accepting there opens it. If they want the notice in Slack too, they can
   run `spoochie slack webhook <their own incoming webhook URL>`, no token needed. If
   anything comes out `FAIL`, show them that line as is.
5. Do not run `spoochie accept`, and do not change permissions or configuration. Only the join.
