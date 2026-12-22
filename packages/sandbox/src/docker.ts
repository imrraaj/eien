import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { Result } from "better-result";
import type { CommandFailed } from "./errors.ts";
import { commandFailed } from "./errors.ts";
import { resolveInRoot } from "./paths.ts";
import { runCopy, runProcess, shellQuote } from "./process.ts";
import type { CopyOptions, DockerOptions, ExecOptions, ExecResult, Sandbox } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
/** Let the in-container `timeout` fire before the Docker CLI is killed. */
const EXEC_GRACE_MS = 15_000;
const DOCKER_TIMEOUT_MS = 20_000;
const START_TIMEOUT_MS = 120_000;
/** `timeout --kill-after` is done within 5 seconds of being told to stop; after this the CLI is killed too. */
const ABORT_GRACE_MS = 8_000;
/** Marks the processes of one exec, so that exactly those can be stopped. */
const EXEC_ID = "EIEN_EXEC";

/** `docker exec` argv for one fresh `bash -lc` inside the long-lived container. Exported for tests. */
export function dockerExecArgs(
    name: string,
    command: string,
    cwd: string,
    timeoutSec: number,
    stdin: boolean,
    id?: string,
): string[] {
    return [
        "exec",
        ...(stdin ? ["-i"] : []),
        ...(id === undefined ? [] : ["-e", `${EXEC_ID}=${id}`]),
        "-w",
        cwd,
        name,
        "timeout",
        "--signal=TERM",
        "--kill-after=5s",
        `${timeoutSec}s`,
        "bash",
        "-lc",
        command,
    ];
}

/**
 * `docker exec` argv that stops a running exec. Killing the Docker CLI leaves the command running in
 * the container, so signal its `timeout`, which passes it on to the whole command. The exec may only
 * just be starting: look for a few seconds.
 */
export function dockerStopExecArgs(name: string, id: string): string[] {
    const script = `for attempt in 1 2 3 4 5 6; do
    found=
    for process in /proc/[0-9]*; do
        [ "$(cat "$process/comm" 2>/dev/null)" = timeout ] || continue
        tr '\\0' '\\n' 2>/dev/null <"$process/environ" | grep -qxF '${EXEC_ID}=${id}' || continue
        kill -TERM "\${process#/proc/}" && found=1
    done
    [ -z "$found" ] || exit 0
    sleep 0.5
done
exit 1`;
    return ["exec", name, "bash", "-c", script];
}

/** `docker run` argv for a small persistent Linux container. Exported for tests. */
export function dockerRunArgs(name: string, image: string, root: string, network: "bridge" | "none"): string[] {
    return [
        "run",
        "-d",
        "--name",
        name,
        "--init",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--shm-size",
        "1g",
        ...(network === "none" ? ["--network", "none"] : []),
        "-w",
        root,
        image,
        "sleep",
        "infinity",
    ];
}

/**
 * Whether the in-container `timeout` ended the command. Its codes are not unique (137 is also
 * an out-of-memory kill), so they only count once the time was actually up. Exported for tests.
 */
export function hitTimeout(exitCode: number, elapsedMs: number, timeoutSec: number): boolean {
    return (exitCode === 124 || exitCode === 137) && elapsedMs >= timeoutSec * 1_000;
}

export function dockerCopyInArgs(name: string, localPath: string, remotePath: string): string[] {
    return ["cp", localPath, `${name}:${remotePath}`];
}

export function dockerCopyOutArgs(name: string, remotePath: string, localPath: string): string[] {
    return ["cp", `${name}:${remotePath}`, localPath];
}

/**
 * Sandbox backed by a long-lived Docker container. The container keeps the
 * filesystem and background processes alive; every command is a fresh
 * `docker exec ... bash -lc`.
 */
export class DockerSandbox implements Sandbox {
    readonly driver = "docker";
    readonly name: string;
    readonly root: string;
    readonly options: DockerOptions;

    private ready = false;
    private starting?: Promise<void>;

    constructor(config: { name: string; root: string; docker: DockerOptions }) {
        this.name = config.name;
        this.root = config.root;
        this.options = config.docker;

        if (!this.root.startsWith("/")) throw new Error(`sandbox workspace root must be absolute: ${this.root}`);

        const probe = spawnSync("docker", ["--version"], { encoding: "utf8" });
        if (probe.error || probe.status !== 0) {
            throw new Error("docker is not installed or not runnable. Install Docker on the host.");
        }
    }

    private ensure(): Promise<void> {
        if (this.ready) return Promise.resolve();
        if (!this.starting) {
            this.starting = this.startContainer()
                .then(() => {
                    this.ready = true;
                })
                .finally(() => {
                    this.starting = undefined;
                });
        }
        return this.starting;
    }

    private async startContainer(): Promise<void> {
        const inspect = await runProcess("docker", ["inspect", "-f", "{{.State.Running}}", this.name], {
            timeoutMs: DOCKER_TIMEOUT_MS,
        });
        if (inspect.exitCode === 0) {
            if (inspect.output.trim() === "true") return;
            const started = await runProcess("docker", ["start", this.name], { timeoutMs: START_TIMEOUT_MS });
            if (started.exitCode !== 0) {
                throw new Error(`could not start Docker container ${this.name}: ${started.output.trim()}`);
            }
            return;
        }
        if (!/no such (object|container)/i.test(inspect.output)) {
            throw new Error(`could not inspect Docker container ${this.name}: ${inspect.output.trim()}`);
        }

        const run = await runProcess(
            "docker",
            dockerRunArgs(this.name, this.options.image, this.root, this.options.network),
            { timeoutMs: START_TIMEOUT_MS },
        );
        if (run.exitCode !== 0) {
            throw new Error(
                `could not start Docker container ${this.name} from ${this.options.image}: ${run.output.trim()}`,
            );
        }
    }

    async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1_000));
        return this.execOnce(command, options, timeoutSec, true);
    }

    private async execOnce(
        command: string,
        options: ExecOptions,
        timeoutSec: number,
        retry: boolean,
    ): Promise<ExecResult> {
        await this.ensure();
        options.signal?.throwIfAborted();
        const startedAt = Date.now();
        const id = randomUUID();
        const giveUp = new AbortController();
        const onAbort = () => {
            setTimeout(() => giveUp.abort(), ABORT_GRACE_MS).unref();
            void runProcess("docker", dockerStopExecArgs(this.name, id), { timeoutMs: ABORT_GRACE_MS }).catch(
                () => undefined,
            );
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        const run = await runProcess(
            "docker",
            dockerExecArgs(this.name, command, options.cwd ?? this.root, timeoutSec, options.stdin !== undefined, id),
            {
                timeoutMs: timeoutSec * 1_000 + EXEC_GRACE_MS,
                signal: giveUp.signal,
                stdin: options.stdin,
                maxOutput: options.maxOutput,
            },
        ).finally(() => options.signal?.removeEventListener("abort", onAbort));

        // A container removed or stopped out-of-band is safe to replace: the
        // command did not run.
        if (
            retry &&
            run.exitCode !== 0 &&
            /Error response from daemon:.*(No such container|is not running)/i.test(run.output)
        ) {
            this.ready = false;
            await this.ensure();
            return this.execOnce(command, options, timeoutSec, false);
        }

        return {
            ...run,
            timedOut: run.timedOut || hitTimeout(run.exitCode, Date.now() - startedAt, timeoutSec),
        };
    }

    async copyIn(
        localPath: string,
        remotePath: string,
        options: CopyOptions = {},
    ): Promise<Result<void, CommandFailed>> {
        const resolved = resolveInRoot(this.root, remotePath);
        if (resolved.isErr()) return Result.err(commandFailed(1, resolved.error.message, "invalid sandbox path"));

        await this.ensure();
        const parent = posix.dirname(resolved.value);
        const made = await this.exec(`mkdir -p -- ${shellQuote(parent)}`, { timeoutMs: 15_000 });
        if (made.exitCode !== 0) {
            return Result.err(commandFailed(made.exitCode, made.output, `could not create ${parent}`));
        }
        return runCopy("docker", dockerCopyInArgs(this.name, localPath, resolved.value), options);
    }

    async copyOut(
        remotePath: string,
        localPath: string,
        options: CopyOptions = {},
    ): Promise<Result<void, CommandFailed>> {
        const resolved = resolveInRoot(this.root, remotePath);
        if (resolved.isErr()) return Result.err(commandFailed(1, resolved.error.message, "invalid sandbox path"));

        await this.ensure();
        const temp = `/tmp/eien-out-${randomUUID()}`;
        try {
            // Dereference symlinks inside the container before handing the file
            // to `docker cp`, so the host never receives a link to a host path.
            const prepared = await this.exec(`cp -L -R -p -f -- ${shellQuote(resolved.value)} ${shellQuote(temp)}`, {
                timeoutMs: 60_000,
            });
            if (prepared.exitCode !== 0) {
                return Result.err(commandFailed(prepared.exitCode, prepared.output, `cannot read ${resolved.value}`));
            }
            await mkdir(dirname(localPath), { recursive: true });
            return await runCopy("docker", dockerCopyOutArgs(this.name, temp, localPath), options);
        } finally {
            await this.exec(`rm -rf -- ${shellQuote(temp)}`, { timeoutMs: 15_000 }).catch(() => undefined);
        }
    }
}
