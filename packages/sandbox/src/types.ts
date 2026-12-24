import type { Logger } from "@eien/core";
import type { Result } from "better-result";
import type { CommandFailed } from "./errors.ts";

/** Transport-agnostic view of the sandbox the agent works in. */

export interface ExecOptions {
    /** Directory inside the sandbox; defaults to the sandbox root. */
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    stdin?: string;
}

export interface ExecResult {
    output: string;
    exitCode: number;
    timedOut: boolean;
    /** The middle is missing: there was more than about 1 MB. */
    truncated: boolean;
}

export interface CopyOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}

/**
 * Where commands and files go, as the agent sees it. Always built from a
 * `SandboxBackend`; callers never see the transport.
 */
export interface Sandbox {
    /** Driver name for logs and `/status`, e.g. "docker" or "sbx". */
    readonly driver: string;
    /** Sandbox or container name, for logs. */
    readonly name: string;
    /** Workspace root inside the sandbox, e.g. "/work". */
    readonly root: string;
    /** What the model should know about this environment, as Markdown. */
    readonly manual?: string;
    exec(command: string, options?: ExecOptions): Promise<ExecResult>;
    /** Copy a host file to an absolute path in the sandbox. */
    copyIn(localPath: string, remotePath: string, options?: CopyOptions): Promise<Result<void, CommandFailed>>;
    /** Copy a sandbox file to the host. */
    copyOut(remotePath: string, localPath: string, options?: CopyOptions): Promise<Result<void, CommandFailed>>;
    /** Release any long-lived process the backend keeps. */
    close?(): Promise<void>;
}

export interface BackendExecOptions {
    /** Absolute directory inside the sandbox. */
    cwd: string;
    timeoutMs: number;
    /** Aborts when the user stops the run or the time is up. The command itself must then be killed. */
    signal: AbortSignal;
    stdin?: string;
    /** Stream stdout and stderr here, in order. Not needed when `output` is returned instead. */
    onOutput: (chunk: string | Uint8Array) => void;
}

export interface BackendExecResult {
    exitCode: number;
    /** Combined stdout and stderr, for backends that do not stream. Takes the place of `onOutput`; prefer that for memory's sake. */
    output?: string;
    timedOut?: boolean;
    /** `output` was already shortened. */
    truncated?: boolean;
}

export interface BackendCopyOptions {
    timeoutMs: number;
    signal: AbortSignal;
}

/**
 * What a sandbox driver implements. eien adds timeouts and a cap on
 * streamed output around it. Failures are thrown.
 *
 * The sandbox needs bash and coreutils, and must run several commands at once.
 */
export interface SandboxBackend {
    /** Overrides the configured name, for logs and the prompt. */
    readonly name?: string;
    /** Overrides the configured workspace root. */
    readonly root?: string;
    /** What the model should know about this environment (tools, privileges, clock), as Markdown. */
    readonly manual?: string;
    /** The backend ends commands and copies at `timeoutMs` itself, so `signal` only means "stopped by the user". */
    readonly handlesTimeout?: boolean;
    /** Run `command` with bash. A non-zero exit is a result; throw only when it could not be run. */
    exec(command: string, options: BackendExecOptions): Promise<BackendExecResult>;
    /** Copy a host file to an absolute path whose directory exists. */
    copyIn(localPath: string, remotePath: string, options: BackendCopyOptions): Promise<void>;
    /** Copy a sandbox file to the host. Must write a regular file, never a symlink. */
    copyOut(remotePath: string, localPath: string, options: BackendCopyOptions): Promise<void>;
    /** Called on shutdown. The sandbox and its files should survive it. */
    close?(): Promise<void>;
}

export interface SandboxContext {
    /** Configured sandbox name (`SBX_NAME`). */
    name: string;
    /** Configured workspace root (`SBX_WORKDIR`). */
    root: string;
    /** The gateway's environment, for driver settings and API keys. */
    env: Readonly<Record<string, string | undefined>>;
    /** Host directory for this driver's own state, such as a remote sandbox ID. */
    stateDir: string;
    log: Logger;
}

export type SandboxFactory = (context: SandboxContext) => SandboxBackend | Promise<SandboxBackend>;
