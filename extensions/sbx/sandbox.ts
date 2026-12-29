import { AGENT_BROWSER_MANUAL, commandFailed, copyOrThrow, runProcess, shellQuote } from "@eien/extensions";
import type { CopyOptions, ExecOptions, ExecResult, SandboxBackend } from "@eien/extensions";
import { randomUUID } from "node:crypto";

/** What bootstrap.sh installs. */
const TOOLCHAIN =
    "The sandbox has ffmpeg, ImageMagick (convert), pandoc, poppler, git, curl, and a headless Chrome. sudo works without a password: install system packages with `sudo apt-get install -y`, and Node CLIs with `sudo npm install -g`. Avoid downloading and running untrusted binaries. The sandbox clock is UTC.";
const MANUAL = `${TOOLCHAIN}\n\n${AGENT_BROWSER_MANUAL}`;

/** How long the host waits past the timeout for `sbx` to report that the command was ended. */
const EXEC_GRACE_MS = 15_000;

/**
 * argv for `sbx exec`, ending with the remote shell command. The time limit is kept in the sandbox:
 * ending `sbx` on the host may leave the command running. Exported for tests.
 */
export function sbxExecArgs(
    name: string,
    command: string,
    cwd: string,
    timeoutSec: number,
    stdin: boolean,
): Array<string> {
    const limit = ["timeout", "--signal=TERM", "--kill-after=5s", `${timeoutSec}s`];
    return ["exec", ...(stdin ? ["-i"] : []), "-w", cwd, name, ...limit, "bash", "-lc", command];
}

/** Sandbox managed by a host-installed Docker Sandboxes daemon (`sbx`). */
export class SbxSandbox implements SandboxBackend {
    readonly manual = MANUAL;
    readonly handlesTimeout = true;
    readonly name: string;

    constructor(name: string) {
        this.name = name;
    }

    async exec(command: string, options: ExecOptions & { cwd: string; timeoutMs: number }): Promise<ExecResult> {
        const timeoutSec = Math.max(1, Math.ceil(options.timeoutMs / 1000));
        const args = sbxExecArgs(this.name, command, options.cwd, timeoutSec, options.stdin !== undefined);
        const startedAt = Date.now();
        const run = await runProcess("sbx", args, { ...options, timeoutMs: timeoutSec * 1000 + EXEC_GRACE_MS });
        // `timeout` exits with 124, or 137 when it had to kill; a command may use these codes itself.
        const ended = [124, 137].includes(run.exitCode) && Date.now() - startedAt >= timeoutSec * 1000;
        return { ...run, timedOut: run.timedOut || ended };
    }

    copyIn(localPath: string, remotePath: string, options?: CopyOptions): Promise<void> {
        return copyOrThrow("sbx", ["cp", localPath, `${this.name}:${remotePath}`], options);
    }

    async copyOut(remotePath: string, localPath: string, options: CopyOptions): Promise<void> {
        const temp = `/tmp/eien-out-${randomUUID()}`;
        const limits = { cwd: "/", signal: options.signal };
        try {
            // Follow links in the sandbox, so the host never receives a link to a host path.
            const copy = `cp -L -R -p -f -- ${shellQuote(remotePath)} ${shellQuote(temp)}`;
            const prepared = await this.exec(copy, { ...limits, timeoutMs: 60_000 });
            if (prepared.exitCode !== 0) {
                throw commandFailed(prepared.exitCode, prepared.output, `cannot read ${remotePath}`);
            }
            options.signal?.throwIfAborted();
            await copyOrThrow("sbx", ["cp", `${this.name}:${temp}`, localPath], options);
        } finally {
            await this.exec(`rm -rf -- ${shellQuote(temp)}`, { cwd: "/", timeoutMs: 15_000 }).catch(() => undefined);
        }
    }
}
