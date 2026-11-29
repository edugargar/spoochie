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
   the step 3 command fails with "neither the verified binary nor Bun is available", the
   session started without the hook: tell them to restart Claude Code and paste the
   invite again. Only if, after restarting, the hook says it could not download the
   binary is Bun the alternative (`curl -fsSL https://bun.sh/install | bash`).
2. The verification code. Since 0.10 an invite comes with a 6-digit code that the
   inviter tells the person separately (in person, a call, another chat), never inside
   the line, so that whoever reads the line first cannot join in their place. If what
   they pasted already says it (for example "the code is 123 456"), use those 6 digits.
   Do not guess it and do not look for it in files or mail.
3. `spoochie join <what they pasted, whole, as is> --code <the 6 digits>`, or without
   `--code` if they gave none. The command cleans up whatever is extra on its own (the
   leading "spoochie join", mail or chat quotes, the plugin slash, the sentence with the
   code). The invite may have come by mail, chat or anything else; none of it needs
   Slack. Do not ask for a Slack id: `--user <U0..>` is optional and only adds Slack DMs
   from other people's bots.
   If `join` stops with "This invite needs its verification code", it has done nothing
   yet: ask them "What is the 6-digit code <inviter> told you? It is not in the invite on
   purpose." and run the same command again with `--code`. An invite from before 0.10
   has no code and `join` does not ask.
4. If the invite was into a group, `join` says so: the group's member list arrives from
   its admin a little later, and then everyone in it is in their contacts
   (`spoochie group list` shows it once it is there). Nothing to do meanwhile.
5. `join` already runs the selftest at the end. If everything comes out `ok`, tell them
   they are in and that the first time someone opens a spoochie to them a notice shows
   on their Mac; accepting there opens it. If they want the notice in Slack too, they can
   run `spoochie slack webhook <their own incoming webhook URL>`, no token needed. If
   anything comes out `FAIL`, show them that line as is. If later the inviter says their
   key never arrived, the code was probably wrong: check it with the inviter and run the
   join again with the right one. Three wrong codes delete the invite, and then the
   inviter has to make a new one.
6. Do not run `spoochie accept`, and do not change permissions or configuration. Only the join.
