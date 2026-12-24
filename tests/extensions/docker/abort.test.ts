import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerSandbox } from "../../../extensions/docker/sandbox.ts";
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
