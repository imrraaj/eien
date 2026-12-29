import {
    AGENT_BROWSER_MANUAL,
    DEFAULT_TIMEOUT_MS,
    commandFailed,
    copyOrThrow,
    runProcess,
    shellQuote,
} from "@eien/extensions";
import type { CopyOptions, ExecOptions, ExecResult, Logger, SandboxBackend, SandboxContext } from "@eien/extensions";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

/** What bootstrap.sh installs. */
const TOOLCHAIN =
    "The sandbox has ffmpeg, ImageMagick (convert), pandoc, poppler, python3, git, curl, jq, and ripgrep. Install Python packages with `pip install --user --break-system-packages` and Node CLIs with `npm install -g`; the sandbox is unprivileged, so apt-get is not available. Avoid downloading and running untrusted binaries. The sandbox clock is UTC.";
const MANUAL = `${TOOLCHAIN}\n\n${AGENT_BROWSER_MANUAL}\nThe image can be built without the browser: if agent-browser is not found, say so instead of installing one.`;

/** Let the in-container `timeout` fire before the Docker CLI is killed. */
const EXEC_GRACE_MS = 15_000;
const DOCKER_TIMEOUT_MS = 20_000;
const START_TIMEOUT_MS = 120_000;
/** `timeout --kill-after` is done within 5 seconds of being told to stop; after this the CLI is killed too. */
const ABORT_GRACE_MS = 8000;
/** Marks the processes of one exec, so that exactly those can be stopped. */
const EXEC_ID = "EIEN_EXEC";

const DEFAULT_IMAGE = "eien/sandbox:local";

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
    return { image: env.SANDBOX_DOCKER_IMAGE?.trim() || DEFAULT_IMAGE, network };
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
        // Built here, never published: a missing one must not be looked for on Docker Hub.
        ...(image === DEFAULT_IMAGE ? ["--pull", "never"] : []),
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
    private readonly log: Pick<Logger, "warn">;

    private ready = false;
    private starting?: Promise<void>;
    /** How often the container was found or made ready. */
    private starts = 0;

    constructor(config: { name: string; root: string; docker: DockerOptions; log: Pick<Logger, "warn"> }) {
        this.name = config.name;
        this.root = config.root;
        this.options = config.docker;
        this.log = config.log;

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
                    this.starts++;
                })
                .finally(() => {
                    this.starting = undefined;
                });
        }
        return this.starting;
    }

    private inspect(format: string): Promise<ExecResult> {
        return runProcess("docker", ["inspect", "-f", format, this.name], { timeoutMs: DOCKER_TIMEOUT_MS });
    }

    /** The settings only apply to a new container, and replacing this one would lose its files. */
    private warnIfDifferent(network: string | undefined, image: string | undefined): void {
        const { options } = this;
        const isolated = network === "none";
        if (network !== undefined && isolated !== (options.network === "none")) {
            this.log.warn("the sandbox container has another network than configured; recreate it to change that", {
                container: this.name,
                network,
                configured: options.network,
            });
        }
        if (image !== undefined && image !== options.image) {
            this.log.warn("the sandbox container has another image than configured; recreate it to change that", {
                container: this.name,
                image,
                configured: options.image,
            });
        }
    }

    private async startContainer(): Promise<void> {
        const inspect = await this.inspect("{{.State.Running}} {{.HostConfig.NetworkMode}} {{.Config.Image}}");
        if (inspect.exitCode === 0) {
            const [running, network, image] = inspect.output.trim().split(" ");
            this.warnIfDifferent(network, image);
            if (running === "true") {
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
        const { starts } = this;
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

        // A container removed or stopped out-of-band is safe to replace: the command did not run. One that
        // still runs, and was not replaced meanwhile, did run it: those words are the command's own output.
        if (
            retry &&
            run.exitCode !== 0 &&
            /Error response from daemon:.*(No such container|is not running)/i.test(run.output) &&
            (this.starts !== starts || (await this.inspect("{{.State.Running}}")).output.trim() !== "true")
        ) {
            this.ready &&= this.starts !== starts;
            await this.ensure();
            return this.execOnce(command, options, timeoutSec, false);
        }

        return {
            ...run,
            timedOut: run.timedOut || hitTimeout(run.exitCode, Date.now() - startedAt, timeoutSec),
        };
    }

    async copyIn(localPath: string, remotePath: string, options: CopyOptions = {}): Promise<void> {
        // Not `docker cp`: its files belong to root, and the agent could not change them.
        const script = 'exec docker exec -i "$1" sh -c \'cat > "$1"\' sh "$2" < "$3"';
        await copyOrThrow("sh", ["-c", script, "sh", this.name, remotePath, localPath], options);
    }

    async copyOut(remotePath: string, localPath: string, options: CopyOptions = {}): Promise<void> {
        const temp = `/tmp/eien-out-${randomUUID()}`;
        try {
            // Dereference symlinks inside the container before handing the file
            // to `docker cp`, so the host never receives a link to a host path.
            const prepared = await this.exec(`cp -L -R -p -f -- ${shellQuote(remotePath)} ${shellQuote(temp)}`, {
                timeoutMs: 60_000,
                signal: options.signal,
            });
            if (prepared.exitCode !== 0) {
                throw commandFailed(prepared.exitCode, prepared.output, `cannot read ${remotePath}`);
            }
            options.signal?.throwIfAborted();
            await copyOrThrow("docker", ["cp", `${this.name}:${temp}`, localPath], options);
        } finally {
            await this.exec(`rm -rf -- ${shellQuote(temp)}`, { timeoutMs: 15_000 }).catch(() => undefined);
        }
    }
}
