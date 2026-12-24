import { errorText } from "@eien/core";
import type { Logger } from "@eien/core";
import { shellQuote } from "@eien/sandbox";
import type { SandboxFactory, SandboxRegistry } from "@eien/sandbox";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export type { Logger } from "@eien/core";
export { commandFailed, shellQuote } from "@eien/sandbox";
export { AGENT_BROWSER_MANUAL } from "./agent-browser.ts";
export { DEFAULT_TIMEOUT_MS, copyOrThrow, runProcess } from "./cli.ts";
export type {
    BackendCopyOptions,
    BackendExecOptions,
    BackendExecResult,
    CopyOptions,
    ExecOptions,
    ExecResult,
    SandboxBackend,
    SandboxContext,
    SandboxFactory,
} from "@eien/sandbox";

/**
 * What an extension can do. Extensions may live outside this repo, where `@eien/*` does not resolve at
 * runtime: they import types only, and get helpers from here.
 */
export interface ExtensionAPI {
    /** Add a driver that `SANDBOX_DRIVER` can select. The factory runs only when it is selected. */
    registerSandbox(driver: string, factory: SandboxFactory): void;
    /** Quote a string for safe use in a POSIX shell command. */
    shellQuote(value: string): string;
}

/** The default export of an extension module. */
export type Extension = (eien: ExtensionAPI) => void | Promise<void>;

export interface LoadExtensionsOptions {
    sandboxes: SandboxRegistry;
    /** Where relative paths and package names are resolved from. */
    baseDir: string;
    log: Logger;
}

/**
 * Load the listed extensions, in order. Only what the operator lists is ever loaded: extensions run on
 * the host with the gateway's privileges. One that fails to load throws, so startup stops.
 */
export async function loadExtensions(specifiers: ReadonlyArray<string>, options: LoadExtensionsOptions): Promise<void> {
    const { sandboxes, baseDir, log } = options;
    const api: ExtensionAPI = {
        registerSandbox: (driver, factory) =>
            sandboxes.register(driver, async (context) => {
                await mkdir(context.stateDir, { recursive: true });
                return factory(context);
            }),
        shellQuote,
    };

    for (const specifier of specifiers) {
        try {
            const path = Bun.resolveSync(specifier, baseDir);
            // oxlint-disable-next-line typescript/no-unsafe-assignment -- `import()` is `any`; the export is checked below
            const module: { default?: unknown } = await import(pathToFileURL(path).href);
            if (typeof module.default !== "function") {
                throw new Error("it has no default export function");
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a function is all that can be checked
            await (module.default as Extension)(api);
            log.info("extension loaded", { extension: specifier, path });
        } catch (error) {
            throw new Error(`could not load extension "${specifier}": ${errorText(error)}`, { cause: error });
        }
    }
}
