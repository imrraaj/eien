import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerSandbox } from "../../packages/sandbox/src/docker.ts";

/** Runs `docker exec` commands as local processes, with the environment and signals of the real thing. */
const FAKE_DOCKER = `#!/usr/bin/env bash
case "$1" in
    --version) echo fake; exit ;;
    inspect) echo true; exit ;;
esac
shift
while true; do
    case "$1" in
        -i) shift ;;
        -w) shift 2 ;;
        -e) export "$2"; shift 2 ;;
        *) break ;;
    esac
done
shift
# A process of its own: killing the CLI must not be what ends the command.
setsid --wait "$@"
`;

let dir: string;
const path = process.env.PATH;

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "eien-docker-"));
    await writeFile(join(dir, "docker"), FAKE_DOCKER);
    await chmod(join(dir, "docker"), 0o755);
    process.env.PATH = `${dir}:${path}`;
});
afterAll(async () => {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
});

const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

async function pidIn(file: string): Promise<number> {
    for (;;) {
        const pid = Number(await readFile(file, "utf8").catch(() => ""));
        if (pid > 0) return pid;
        await Bun.sleep(10);
    }
}

test("aborting an exec stops its processes in the container, and no others", async () => {
    const sandbox = new DockerSandbox({ name: "x", root: "/work", docker: { image: "x", network: "none" } });
    const run = (name: string, signal?: AbortSignal) =>
        sandbox.exec(`sleep 20 & echo $! > ${dir}/${name}; wait; echo survived`, { signal, timeoutMs: 20_000 });

    const abort = new AbortController();
    const stopOther = new AbortController();
    const stopped = run("stopped", abort.signal);
    const other = run("other", stopOther.signal);
    const [stoppedPid, otherPid] = await Promise.all([pidIn(join(dir, "stopped")), pidIn(join(dir, "other"))]);

    abort.abort();
    const result = await stopped;
    expect(result.exitCode).not.toBe(0);
    expect(result.output).not.toContain("survived");
    expect(alive(stoppedPid)).toBe(false);
    expect(alive(otherPid)).toBe(true);

    stopOther.abort();
    await other;
    expect(alive(otherPid)).toBe(false);
});
