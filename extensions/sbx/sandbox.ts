import { AGENT_BROWSER_MANUAL, copyOrThrow, runProcess } from "@eien/extensions";
import type { CopyOptions, ExecOptions, ExecResult, SandboxBackend } from "@eien/extensions";

/** What bootstrap.sh installs. */
const TOOLCHAIN =
    "The sandbox has ffmpeg, ImageMagick (magick/convert), pandoc, poppler, python3, git, curl, jq, ripgrep, and a headless Chrome. Install Python packages with `pip install --user` and Node CLIs with `npm install -g`; the sandbox is unprivileged, so apt-get is not available. Avoid downloading and running untrusted binaries. The sandbox clock is UTC.";
const MANUAL = `${TOOLCHAIN}\n\n${AGENT_BROWSER_MANUAL}`;

/** argv for `sbx exec`, ending with the remote shell command. Exported for tests. */
export function sbxExecArgs(name: string, command: string, cwd?: string): Array<string> {
    const args = ["exec"];
    if (cwd) {
        args.push("-w", cwd);
    }
    args.push(name, "bash", "-lc", command);
    return args;
}

/** `sandbox:path` as `sbx cp` expects it. */
export function sbxRemote(name: string, path: string): string {
    return `${name}:${path}`;
}

/** Sandbox managed by a host-installed Docker Sandboxes daemon (`sbx`). */
export class SbxSandbox implements SandboxBackend {
    readonly manual = MANUAL;
    readonly handlesTimeout = true;
    readonly name: string;
    readonly root: string;

    constructor(config: { name: string; root: string }) {
        this.name = config.name;
        this.root = config.root;
    }

    exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
        const cwd = options.cwd ?? this.root;
        return runProcess("sbx", sbxExecArgs(this.name, command, cwd), options);
    }

    copyIn(localPath: string, remotePath: string, options?: CopyOptions): Promise<void> {
        return copyOrThrow("sbx", ["cp", localPath, sbxRemote(this.name, remotePath)], options);
    }

    copyOut(remotePath: string, localPath: string, options?: CopyOptions): Promise<void> {
        return copyOrThrow("sbx", ["cp", sbxRemote(this.name, remotePath), localPath], options);
    }
}
