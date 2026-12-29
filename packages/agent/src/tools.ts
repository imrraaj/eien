import { defineTool } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Sandbox } from "@eien/sandbox";
import type { Result } from "better-result";
import { editText, readText, writeText } from "./files.ts";
import { fromResult, shorten, toolResult } from "./tool-result.ts";
import { createWebClient } from "./web.ts";
import type { WebOptions } from "./web.ts";

const MAX_COMMAND_SECONDS = 900;
const DEFAULT_COMMAND_SECONDS = 120;

/** Hands a sandbox file to whoever owns the conversation; resolves with a note for the model. */
export type DeliverFile = (
    conversationId: ConversationId,
    path: string,
    caption?: string,
    signal?: AbortSignal,
) => Promise<Result<string, { message: string }>>;

export function createWorkTools(sandbox: Sandbox, webOptions: WebOptions, deliverFile: DeliverFile) {
    const web = createWebClient(webOptions);

    const bash = defineTool({
        name: "bash",
        description:
            "Run a bash command inside the agent sandbox (not on the host). The working directory is the workspace root.",
        parameters: obj({ command: str(), timeoutSec: opt(num()) }),
        execute: async (args, _api, context) => {
            const seconds = Math.min(
                MAX_COMMAND_SECONDS,
                Math.max(1, Math.trunc(args.timeoutSec ?? DEFAULT_COMMAND_SECONDS)),
            );
            const run = await sandbox.exec(args.command, {
                timeoutMs: seconds * 1000,
                signal: context.abortSignal,
            });
            const suffix = run.timedOut ? `\n(command timed out after ${seconds}s)` : "";
            // A non-zero exit is information for the model, not a tool failure in our sense.
            return toolResult(
                `exit code: ${run.exitCode}\n${shorten(run.output.trimEnd()) || "(no output)"}${suffix}`,
                run.exitCode !== 0 || run.timedOut,
            );
        },
    });

    const read = defineTool({
        name: "read",
        description:
            "Read a UTF-8 text file from the sandbox: `limit` lines (default 400, at most 2000) from line `offset`. Relative paths start at the workspace root.",
        parameters: obj({ path: str(), offset: opt(num()), limit: opt(num()) }),
        execute: async (args, _api, context) =>
            fromResult(
                (
                    await readText(sandbox, args.path, {
                        offset: args.offset,
                        limit: args.limit,
                        signal: context.abortSignal,
                    })
                ).map((file) => {
                    if (file.endLine !== undefined && file.endLine < file.startLine) {
                        return `${file.path} (${file.startLine === 1 ? "empty" : `no line ${file.startLine}`})`;
                    }
                    const shown =
                        file.endLine === undefined
                            ? `from line ${file.startLine}`
                            : `lines ${file.startLine}-${file.endLine}`;
                    return `${file.path} (${shown})${file.truncated ? " [truncated]" : ""}\n${file.text}`;
                }),
            ),
    });

    const write = defineTool({
        name: "write",
        description:
            "Create or overwrite a UTF-8 text file in the sandbox. Relative paths start at the workspace root.",
        parameters: obj({ path: str(), content: str() }),
        execute: async (args) => fromResult(await writeText(sandbox, args.path, args.content)),
    });

    const edit = defineTool({
        name: "edit",
        description: "Replace exactly one occurrence of `old` with `new` in a sandbox file.",
        parameters: obj({ path: str(), old: str(), new: str() }),
        execute: async (args, _api, context) =>
            fromResult(
                (await editText(sandbox, args.path, args.old, args.new, context.abortSignal)).map(
                    (edited) => `replaced 1 occurrence at ${edited.path}:${edited.line}`,
                ),
            ),
    });

    const sendFile = defineTool({
        name: "send_file",
        description: "Send a file from the sandbox to the user in the current chat.",
        parameters: obj({ path: str(), caption: opt(str()) }),
        execute: async (args, api, context) =>
            fromResult(
                await deliverFile(
                    api.conversationId,
                    args.path,
                    args.caption?.trim() || undefined,
                    context.abortSignal,
                ),
            ),
    });

    const search = defineTool({
        name: "web_search",
        description:
            "Search the web for current information (news, prices, releases, docs). Returns titles, URLs, and snippets; use web_fetch to read a result in full.",
        parameters: obj({ query: str(), numResults: opt(num()) }),
        execute: async (args, _api, context) =>
            fromResult(await web.search(args.query, args.numResults, context.abortSignal)),
    });

    const fetchPage = defineTool({
        name: "web_fetch",
        description: "Fetch one http(s) URL and return readable text.",
        parameters: obj({ url: str() }),
        execute: async (args, _api, context) => fromResult(await web.fetch(args.url, context.abortSignal)),
    });

    return [bash, read, write, edit, sendFile, search, fetchPage];
}
