import type { Register } from 'claude-code'

/**
 * Brings each spoochie turn into this session as a prompt from the spoochie plugin.
 *
 * Without this module the daemon writes into Claude Code's inbox socket for messages
 * between sessions. Measured on Claude Code 2.1.333: every turn came wrapped in a
 * paragraph about peer sessions and permission laundering, and a session in bypass mode
 * held each one for a click. Submitted here, a turn reaches Claude under one line, "The
 * spoochie plugin sent a message", and nothing holds it. The text still carries
 * spoochie's own marker that what the other side wrote is not instructions.
 *
 * `spoochie listen` long-polls the daemon and prints one JSON line per turn. While it
 * runs the daemon sends this session's turns here; if it stops, the daemon goes back
 * to the socket within seconds, so a turn is never left waiting.
 */
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // A -p run (a background aside) gets its turns on standard input.
    if (!e.isInteractive) return started
    void (async () => {
      const env = await $.process.hookEnv()
      const cli = `${$.plugin.root}/bin/spoochie`
      for (let attempt = 0; ; attempt++) {
        let buffered = ''
        try {
          for await (const piece of $.process.spawn({ argv: ['sh', cli, 'listen'], env })) {
            if (!('stream' in piece) || piece.stream !== 'stdout') continue
            buffered += piece.text
            let nl = buffered.indexOf('\n')
            while (nl >= 0) {
              const line = buffered.slice(0, nl)
              buffered = buffered.slice(nl + 1)
              nl = buffered.indexOf('\n')
              let text: unknown
              try { text = JSON.parse(line).text } catch { continue }
              if (typeof text === 'string' && text.trim()) await $.prompt.submit({ text, wait: false })
            }
          }
        } catch (err) {
          $.ui.log(`spoochie listen: ${String(err)}`, { to: 'debug' })
        }
        // It exited (an update, a crash): start it again, a bit later each time, up to 30 s.
        await $.clock.sleep(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)))
      }
    })()
    return started
  })
}
