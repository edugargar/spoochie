// hooks/register.ts imports its types from 'claude-code', which only exists inside Claude
// Code. aside.ts embeds that file's text (for the aside window's plugin), and that import
// brings it into tsc. This is the shape register.ts uses, loose on purpose: Claude Code
// checks the real thing when it loads the module, and tests/register-hook.test.ts runs it.
declare module "claude-code" {
  type Handler = ($: any, e: any, next: (e: any) => Promise<any>) => Promise<any>;
  export type Register = (on: (event: string, handler: Handler) => void) => void;
}
