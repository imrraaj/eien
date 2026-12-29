import { Result } from "better-result";
import type { ExecOptions, ExecResult, Sandbox } from "../../packages/sandbox/src/types.ts";

export const run = (output = "", exitCode = 0): ExecResult => ({ output, exitCode, timedOut: false, truncated: false });

/** A sandbox that only records commands and answers them with `reply`. */
export function fakeSandbox(reply: (command: string) => ExecResult = () => run(), overrides: Partial<Sandbox> = {}) {
    const calls: Array<{ command: string; options?: ExecOptions }> = [];
    const sandbox: Sandbox = {
        driver: "fake",
        name: "fake",
        root: "/work",
        exec: async (command, options) => {
            calls.push({ command, options });
            return reply(command);
        },
        copyIn: async () => Result.ok(undefined),
        copyOut: async () => Result.ok(undefined),
        ...overrides,
    };
    return { ...sandbox, calls };
}
