/* oxlint-disable typescript/await-thenable -- Bun types `rejects` matchers as void, but they return promises */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../../../packages/core/src/index.ts";
import { DockerSandbox } from "../../../extensions/docker/sandbox.ts";
import type { DockerOptions } from "../../../extensions/docker/sandbox.ts";
import { installFakeDocker } from "./fake-docker.ts";

let dir: string;
const path = process.env.PATH;

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "eien-docker-"));
    await installFakeDocker(dir);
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
        if (pid > 0) {
            return pid;
        }
        await Bun.sleep(10);
    }
}

/** A killed process can take a moment to be reaped. */
async function gone(pid: number): Promise<void> {
    while (alive(pid)) {
        await Bun.sleep(10);
    }
}

const quiet = createLogger({ sink: () => {} });
const open = (docker: DockerOptions = { image: "x", network: "none" }, log = quiet) =>
    new DockerSandbox({ name: "box", root: dir, docker, log });

test("aborting an exec stops its processes in the container, and no others", async () => {
    const sandbox = open();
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
    await gone(stoppedPid);
    expect(alive(otherPid)).toBe(true);

    stopOther.abort();
    await other;
    await gone(otherPid);
}, 60_000);

test("a command that only prints a daemon error is not run again", async () => {
    const file = join(dir, "runs");
    const run = await open().exec(
        `echo x >> ${file}; echo 'Error response from daemon: No such container: box'; exit 1`,
        { timeoutMs: 20_000 },
    );
    expect(run.exitCode).toBe(1);
    expect(await readFile(file, "utf8")).toBe("x\n");
});

test("a container that was removed is replaced, for every command that finds it gone", async () => {
    const sandbox = open();
    expect((await sandbox.exec("echo before")).output).toBe("before\n");
    await writeFile(join(dir, "docker.gone"), "");
    const runs = await Promise.all([sandbox.exec("echo one"), sandbox.exec("echo two")]);
    expect(runs.map(({ output }) => output)).toEqual(["one\n", "two\n"]);
});

test("warns when the container does not have the configured network or image", async () => {
    const lines: Array<string> = [];
    const log = createLogger({ sink: (line) => lines.push(line) });
    await open({ image: "other", network: "none" }, log).exec("true");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"network":"bridge","configured":"none"');
    lines.length = 0;
    await open({ image: "eien/sandbox:local", network: "bridge" }, log).exec("true");
    expect(lines).toEqual([]);
});

test("a copy out follows links, and one that is stopped writes nothing", async () => {
    const sandbox = open();
    await writeFile(join(dir, "target"), "data");
    await symlink(join(dir, "target"), join(dir, "link"));
    await sandbox.copyOut(join(dir, "link"), join(dir, "out"));
    expect((await lstat(join(dir, "out"))).isFile()).toBe(true);

    const copy = sandbox.copyOut(join(dir, "link"), join(dir, "stopped-out"), { signal: AbortSignal.abort() });
    await expect(copy).rejects.toThrow();
    expect(existsSync(join(dir, "stopped-out"))).toBe(false);
});
