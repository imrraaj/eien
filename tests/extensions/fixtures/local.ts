import { spawn } from "node:child_process";
import { copyFile } from "node:fs/promises";
import type { ExtensionAPI } from "../../../packages/extensions/src/index.ts";

/** A streaming driver that leaves every limit to eien. It runs on the host: for tests only. */
export default function (eien: ExtensionAPI): void {
    eien.registerSandbox("local", ({ name }) => ({
        name: `${name}-local`,
        manual: "A local shell.",
        exec: (command, { cwd, stdin, signal, onOutput }) =>
            new Promise((resolve, reject) => {
                const child = spawn("bash", ["-c", command], { cwd, detached: true });
                const kill = () => child.pid !== undefined && process.kill(-child.pid, "SIGKILL");
                signal.addEventListener("abort", kill, { once: true });
                child.stdout.on("data", onOutput);
                child.stderr.on("data", onOutput);
                child.stdin.on("error", () => undefined);
                child.stdin.end(stdin);
                child.on("error", reject);
                child.on("close", (code) => resolve({ exitCode: code ?? 137 }));
            }),
        copyIn: (localPath, remotePath) => copyFile(localPath, remotePath),
        copyOut: (remotePath, localPath) => copyFile(remotePath, localPath),
    }));
}
