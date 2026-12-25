import {
    AGENT_BROWSER_MANUAL,
    DEFAULT_TIMEOUT_MS,
    commandFailed,
    copyOrThrow,
    runProcess,
    shellQuote,
} from "@eien/extensions";
import type { CopyOptions, ExecOptions, ExecResult, SandboxBackend, SandboxContext } from "@eien/extensions";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";

/** What bootstrap.sh installs. */
const TOOLCHAIN =
    "The sandbox has ffmpeg, ImageMagick (magick/convert), pandoc, poppler, python3, git, curl, jq, ripgrep, and a headless Chrome. Install Python packages with `pip install --user` and Node CLIs with `npm install -g`; the sandbox is unprivileged, so apt-get is not available. Avoid downloading and running untrusted binaries. The sandbox clock is UTC.";
const MANUAL = `${TOOLCHAIN}\n\n${AGENT_BROWSER_MANUAL}`;

/** Let the in-container `timeout` fire before the Docker CLI is killed. */
const EXEC_GRACE_MS = 15_000;
const DOCKER_TIMEOUT_MS = 20_000;
const START_TIMEOUT_MS = 120_000;
/** `timeout --kill-after` is done within 5 seconds of being told to stop; after this the CLI is killed too. */
const ABORT_GRACE_MS = 8000;
/** Marks the processes of one exec, so that exactly those can be stopped. */
const EXEC_ID = "EIEN_EXEC";

export interface DockerOptions {
    /** Image the sandbox container runs; the default is built by bootstrap.sh. */
    image: string;
    /** "bridge" keeps Docker networking; "none" isolates the container. */
    network: "bridge" | "none";
}

/** Read the driver's settings from the environment. Bad values throw: the gateway should not start with them. */
export function dockerOptions(env: SandboxContext["env"]): DockerOptions {
    const network = env.SANDBOX_DOCKER_NETWORK?.trim() || "bridge";
    if (network !== "bridge" && network !== "none") {
        throw new Error(`SANDBOX_DOCKER_NETWORK must be "bridge" or "none", not "${network}"`);
    }
    return { image: env.SANDBOX_DOCKER_IMAGE?.trim() || "eien/sandbox:local", network };
}

/** `docker exec` argv for one fresh `bash -lc` inside the long-lived container. Exported for tests. */
export function dockerExecArgs(
    name: string,
    command: string,
    cwd: string,
    timeoutSec: number,
    stdin: boolean,
    id?: string,
): Array<string> {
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
export function dockerStopExecArgs(name: string, id: string): Array<string> {
    const script = `for attempt in 1 2 3 4 5 6; do
    found=
    for process in /proc/[0-9]*; do
        { read -r name <"$process/comm"; } 2>/dev/null && [ "$name" = timeout ] || continue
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
export function dockerRunArgs(name: string, image: string, root: string, network: "bridge" | "none"): Array<string> {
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
    return (exitCode === 124 || exitCode === 137) && elapsedMs >= timeoutSec * 1000;
}

export function dockerCopyInArgs(name: string, localPath: string, remotePath: string): Array<string> {
    return ["cp", localPath, `${name}:${remotePath}`];
}

export function dockerCopyOutArgs(name: string, remotePath: string, localPath: string): Array<string> {
    return ["cp", `${name}:${remotePath}`, localPath];
}

/**
 * Sandbox backed by a long-lived Docker container. The container keeps the
 * filesystem and background processes alive; every command is a fresh
 * `docker exec ... bash -lc`.
 */
export class DockerSandbox implements SandboxBackend {
    readonly manual = MANUAL;
    readonly handlesTimeout = true;
    readonly name: string;
    readonly root: string;
    readonly options: DockerOptions;

    private ready = false;
    private starting?: Promise<void>;

    constructor(config: { name: string; root: string; docker: DockerOptions }) {
        this.name = config.name;
        this.root = config.root;
        this.options = config.docker;

        const probe = spawnSync("docker", ["--version"], { encoding: "utf8" });
        if (probe.error || probe.status !== 0) {
            throw new Error("docker is not installed or not runnable. Install Docker on the host.");
        }
    }

    private ensure(): Promise<void> {
        if (this.ready) {
            return Promise.resolve();
        }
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
            if (inspect.output.trim() === "true") {
                return;
            }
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
        const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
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
                timeoutMs: timeoutSec * 1000 + EXEC_GRACE_MS,
                signal: giveUp.signal,
                stdin: options.stdin,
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

    async copyIn(localPath: string, remotePath: string, options: CopyOptions = {}): Promise<void> {
        const parent = posix.dirname(remotePath);
        const made = await this.exec(`mkdir -p -- ${shellQuote(parent)}`, { timeoutMs: 15_000 });
        if (made.exitCode !== 0) {
            throw commandFailed(made.exitCode, made.output, `could not create ${parent}`);
        }
        await copyOrThrow("docker", dockerCopyInArgs(this.name, localPath, remotePath), options);
    }

    async copyOut(remotePath: string, localPath: string, options: CopyOptions = {}): Promise<void> {
        const temp = `/tmp/eien-out-${randomUUID()}`;
        try {
            // Dereference symlinks inside the container before handing the file
            // to `docker cp`, so the host never receives a link to a host path.
            const prepared = await this.exec(`cp -L -R -p -f -- ${shellQuote(remotePath)} ${shellQuote(temp)}`, {
                timeoutMs: 60_000,
            });
            if (prepared.exitCode !== 0) {
                throw commandFailed(prepared.exitCode, prepared.output, `cannot read ${remotePath}`);
            }
            await copyOrThrow("docker", dockerCopyOutArgs(this.name, temp, localPath), options);
        } finally {
            await this.exec(`rm -rf -- ${shellQuote(temp)}`, { timeoutMs: 15_000 }).catch(() => undefined);
        }
    }
}
