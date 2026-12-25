/* oxlint-disable typescript/no-unsafe-type-assertion, @nkzw/no-instanceof -- fakes and request bodies only need the fields a test uses */
import { afterAll, describe, expect, test } from "bun:test";
import { createWebClient } from "../../packages/agent/src/web.ts";

type Rpc = {
    id?: number;
    method: string;
    params?: { name?: string; arguments?: { query?: string; urls?: Array<string>; numResults?: number } };
};

/** Fake Exa MCP endpoint. `reply` decides each tools/call answer; sessions can be expired. */
function fakeMcp(reply: (call: Rpc) => Response | object) {
    const calls: Array<Rpc> = [];
    let sessions = 0;
    const valid = new Set<string>();
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            const body = (await request.json()) as Rpc;
            calls.push(body);
            if (body.method === "initialize") {
                const session = `s${++sessions}`;
                valid.add(session);
                return Response.json(
                    { jsonrpc: "2.0", id: body.id, result: {} },
                    { headers: { "mcp-session-id": session } },
                );
            }
            if (body.method === "notifications/initialized") {
                return new Response(null, { status: 202 });
            }
            if (!valid.has(request.headers.get("mcp-session-id") ?? "")) {
                return new Response("expired", { status: 404 });
            }
            const answer = reply(body);
            return answer instanceof Response ? answer : Response.json({ jsonrpc: "2.0", id: body.id, result: answer });
        },
    });
    return { server, calls, expireAll: () => valid.clear(), url: `http://localhost:${server.port}/mcp` };
}

const text = (value: string, isError = false) => ({ content: [{ type: "text", text: value }], isError });

describe("web client", () => {
    const mcp = fakeMcp((call) => {
        const args = call.params?.arguments ?? {};
        if (args.query === "boom") {
            return text("rate limited", true);
        }
        if (args.query === "garbage") {
            return { content: "not a list" };
        }
        if (args.query === "sse") {
            const frames = [
                ": keepalive",
                "data: not json",
                `data: ${JSON.stringify({ jsonrpc: "2.0", id: 999, result: text("somebody else's") })}`,
                `data: ${JSON.stringify({ jsonrpc: "2.0", id: call.id, result: text("from sse") })}`,
            ];
            return new Response(frames.join("\n"), { headers: { "content-type": "text/event-stream" } });
        }
        if (args.query === "long") {
            return text("x".repeat(14_010));
        }
        return text(`results for ${String(args.query ?? args.urls?.[0])}`);
    });
    const web = createWebClient({ mcpUrl: mcp.url });
    afterAll(() => mcp.server.stop(true));

    test("searches and fetches", async () => {
        expect((await web.search("bun")).unwrap()).toBe("results for bun");
        expect((await web.fetch("https://example.com/x")).unwrap()).toBe("results for https://example.com/x");
    });

    test("reads the matching frame from an SSE response", async () => {
        expect((await web.search("sse")).unwrap()).toBe("from sse");
    });

    test("cuts a long result and says how much is missing", async () => {
        const result = (await web.search("long")).unwrap();
        expect(result).toBe(`${"x".repeat(14_000)}\n\n… [10 characters truncated]`);
    });

    test("tries to open a session again after a failure", async () => {
        let up = false;
        const server = Bun.serve({
            port: 0,
            fetch(request) {
                return up ? fetch(mcp.url, request) : new Response("starting", { status: 503 });
            },
        });
        const client = createWebClient({ mcpUrl: `http://localhost:${server.port}/mcp` });
        expect((await client.search("bun")).isErr()).toBe(true);
        up = true;
        expect((await client.search("bun")).unwrap()).toBe("results for bun");
        await server.stop(true);
    });

    test("turns tool errors and malformed results into WebFailed", async () => {
        const failed = await web.search("boom");
        expect(failed.isErr() && failed.error).toMatchObject({ _tag: "WebFailed", message: "rate limited" });
        const garbage = await web.search("garbage");
        expect(garbage.isErr() && garbage.error.message).toBe("MCP returned an invalid result");
    });

    test("rejects bad input before calling out", async () => {
        const before = mcp.calls.length;
        const empty = await web.search("   ");
        const ftp = await web.fetch("ftp://example.com");
        const creds = await web.fetch("https://user:pw@example.com");
        expect([empty, ftp, creds].map((result) => result.isErr() && result.error._tag)).toEqual([
            "InvalidWebInput",
            "InvalidWebInput",
            "InvalidWebInput",
        ]);
        expect(mcp.calls.length).toBe(before);
    });

    test("opens a new session once when the old one expires", async () => {
        const opened = () => mcp.calls.filter((call) => call.method === "initialize").length;
        const before = opened();
        mcp.expireAll();
        expect((await web.search("again")).unwrap()).toBe("results for again");
        expect(opened()).toBe(before + 1);
    });

    test("reports an answer that breaks off, and works again afterwards", async () => {
        let broken = true;
        const flaky = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
                data(socket) {
                    if (broken) {
                        socket.end("HTTP/1.1 200 OK\r\ncontent-length: 500\r\n\r\n{");
                        return;
                    }
                    socket.end("HTTP/1.1 503 Down\r\ncontent-length: 4\r\nconnection: close\r\n\r\nbusy");
                },
            },
        });
        const client = createWebClient({ mcpUrl: `http://127.0.0.1:${flaky.port}/` });
        const first = await client.search("x");
        expect(first.isErr() && first.error._tag).toBe("WebFailed");
        broken = false;
        const second = await client.search("x");
        expect(second.isErr() && second.error.message).toContain("HTTP 503): busy");
        flaky.stop(true);
    });

    test("stops when the run is stopped", async () => {
        const result = await web.search("bun", undefined, AbortSignal.abort());
        expect(result.isErr() && result.error._tag).toBe("WebFailed");
    });

    test("reports an unreachable endpoint as WebFailed", async () => {
        const offline = createWebClient({ mcpUrl: "http://127.0.0.1:1/mcp" });
        const result = await offline.search("x");
        expect(result.isErr() && result.error._tag).toBe("WebFailed");
    });
});
