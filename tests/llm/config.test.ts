import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadEnv } from "../../packages/core/src/index.ts";
import {
    createLlm,
    loadModelsFile,
    loadSelectionFile,
    resolveSelection,
    saveSelection,
} from "../../packages/llm/src/index.ts";
import { tempDir } from "../temp-dir.ts";
import type { ModelSelection } from "../../packages/llm/src/index.ts";

const catalog: Array<ModelSelection> = [
    {
        provider: "openrouter",
        modelId: "anthropic/claude-sonnet-4.5",
        ref: "openrouter/anthropic/claude-sonnet-4.5",
    },
    {
        provider: "openrouter",
        modelId: "openai/gpt-5.1",
        ref: "openrouter/openai/gpt-5.1",
    },
    { provider: "local", modelId: "gpt-5.1", ref: "local/gpt-5.1" },
];

describe("resolveSelection", () => {
    test("accepts a unique bare id or trailing segment", () => {
        expect(resolveSelection("anthropic/claude-sonnet-4.5", catalog)?.provider).toBe("openrouter");
        expect(resolveSelection("Claude-Sonnet-4.5", catalog)?.provider).toBe("openrouter");
        // An id in full counts before one that only ends like it.
        expect(resolveSelection("gpt-5.1", catalog)?.provider).toBe("local");
    });

    test("refuses ambiguous shorthand", () => {
        const ambiguous: Array<ModelSelection> = [
            { provider: "a", modelId: "x", ref: "a/x" },
            { provider: "b", modelId: "x", ref: "b/x" },
        ];
        expect(resolveSelection("x", ambiguous)).toBeUndefined();
        // Not even when a wider rule would leave one: that would switch to a model nobody named.
        const refs = ["fast/qwen3-32b", "groq/qwen3-32B", "openrouter/qwen/Qwen3-32B"];
        const cased = refs.map((ref) => ({
            provider: ref.split("/")[0] ?? "",
            modelId: ref.replace(/^\w+\//, ""),
            ref,
        }));
        expect(resolveSelection("Qwen3-32B", cased)).toBeUndefined();
    });

    test("is case-insensitive", () => {
        expect(resolveSelection("OPENROUTER/OpenAI/GPT-5.1", catalog)?.ref).toBe("openrouter/openai/gpt-5.1");
    });

    test("ignores unknown models", () => {
        expect(resolveSelection("nope", catalog)).toBeUndefined();
    });
});

const dir = tempDir();

describe("model config", () => {
    test("rejects an invalid catalog", async () => {
        const path = join(dir, "bad.json");
        await writeFile(path, JSON.stringify({ providers: { local: { models: [] } } }));
        expect(() => loadModelsFile(path)).toThrow(/Invalid model config/);
        const twice = { baseUrl: "http://localhost/v1", models: [{ id: "m" }, { id: "m" }] };
        await writeFile(path, JSON.stringify({ providers: { local: twice } }));
        expect(() => loadModelsFile(path)).toThrow(/lists a model id twice/);
        await writeFile(
            path,
            JSON.stringify({ providers: { local: { baseUrl: "localhost:1/v1", models: [{ id: "m" }] } } }),
        );
        expect(() => loadModelsFile(path)).toThrow(/http\(s\) URL/);
    });

    test("missing files are not an error", async () => {
        expect(loadModelsFile(join(dir, "missing.json"))).toBeUndefined();
    });

    test("persists and restores the selection", () => {
        const path = join(dir, "model.json");
        saveSelection(path, "local/gpt-5.1");
        expect(loadSelectionFile(path)).toBe("local/gpt-5.1");
    });

    test("a damaged selection file counts as no selection", async () => {
        const path = join(dir, "damaged.json");
        await writeFile(path, '{"selected": "loc');
        expect(loadSelectionFile(path)).toBeUndefined();
    });

    test("builds a registry and restores the saved model", async () => {
        const path = join(dir, "models.json");
        await writeFile(
            path,
            JSON.stringify({
                selected: "local/gpt-5.1",
                providers: {
                    local: {
                        baseUrl: "http://localhost:11434/v1",
                        apiKey: "x",
                        models: [{ id: "gpt-5.1" }, { id: "qwen3", name: "Qwen 3" }],
                    },
                    other: {
                        baseUrl: "http://localhost:8080/v1",
                        apiKeyEnv: "EIEN_TEST_UNSET_KEY",
                        models: [{ id: "m" }],
                    },
                },
            }),
        );
        const env = loadEnv({ STATE_DIR: dir, MODELS_PATH: path });
        const llm = createLlm(env);
        expect(llm.catalog.map((entry) => entry.ref)).toEqual(["local/gpt-5.1", "local/qwen3", "other/m"]);
        expect(llm.selection.ref).toBe("local/gpt-5.1");
        expect(llm.missingKeys).toEqual([{ provider: "other", variable: "EIEN_TEST_UNSET_KEY" }]);
        expect(llm.models.getModels().map((model) => `${model.provider}/${model.id}`)).toEqual([
            "local/gpt-5.1",
            "local/qwen3",
            "other/m",
        ]);
    });

    test("starts on the saved model, then the selected one, then the first", async () => {
        const path = join(dir, "order.json");
        const baseUrl = "http://localhost:1/v1";
        const save = (selected: string) =>
            writeFile(
                path,
                JSON.stringify({
                    selected,
                    providers: { a: { baseUrl, models: ["1", "2", "3"].map((id) => ({ id })) } },
                }),
            );
        const saved = join(dir, "order-model.json");
        const env = loadEnv({ MODELS_PATH: path, MODEL_SELECTION_PATH: saved });
        await save("a/2");
        createLlm(env).remember({ provider: "a", modelId: "3", ref: "a/3" });
        expect(createLlm(env)).toMatchObject({ selection: { ref: "a/3" }, unknownModels: [] });
        saveSelection(saved, "gone/model");
        expect(createLlm(env)).toMatchObject({ selection: { ref: "a/2" }, unknownModels: ["gone/model"] });
        await save("a/typo");
        expect(createLlm(env)).toMatchObject({ selection: { ref: "a/1" }, unknownModels: ["gone/model", "a/typo"] });
    });

    test("a MODELS_PATH without a file stops startup", () => {
        const path = join(dir, "typo.json");
        expect(() => createLlm(loadEnv({ MODELS_PATH: path, LLM_API_KEY: "x", MODEL_MAIN: "m" }))).toThrow(path);
    });

    test("the OpenRouter key goes to OpenRouter only", () => {
        const env = { STATE_DIR: join(dir, "none"), OPENROUTER_API_KEY: "secret", MODEL_MAIN: "m" };
        expect(createLlm(loadEnv(env)).selection.ref).toBe("eien/m");
        expect(() => createLlm(loadEnv({ ...env, LLM_BASE_URL: "http://localhost:1/v1" }))).toThrow(
            /Set LLM_API_KEY in/,
        );
    });

    test("sends the key, headers and reasoning that were configured, and nothing made up", async () => {
        const seen: Array<{ headers: Headers; body: unknown }> = [];
        const server = Bun.serve({
            port: 0,
            async fetch(request) {
                seen.push({ headers: request.headers, body: await request.json() });
                return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
            },
        });
        const baseUrl = `http://localhost:${server.port}/v1`;
        const models = [{ id: "m", reasoning: true }];
        const path = join(dir, "requests.json");
        const providers = {
            keyless: { baseUrl, headers: { "X-Custom": "yes" }, models },
            // Its id alone makes pi-ai speak OpenRouter's dialect.
            openrouter: { baseUrl, apiKey: "secret", models },
        };
        await writeFile(path, JSON.stringify({ providers }));
        const llm = createLlm(loadEnv({ MODELS_PATH: path, MODEL_SELECTION_PATH: join(dir, "requests-model.json") }));
        for (const model of llm.models.getModels()) {
            await llm.models
                .streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] })
                .result();
        }
        await server.stop(true);
        expect(seen.map(({ headers }) => [headers.get("authorization"), headers.get("x-custom")])).toEqual([
            ["Bearer unused", "yes"],
            ["Bearer secret", null],
        ]);
        expect(seen.map(({ headers }) => headers.get("x-title"))).toEqual([null, null]);
        expect(seen[1]?.body).not.toHaveProperty("reasoning");
    });
});

const state = tempDir();

test("LLM_BASE_URL must be an http(s) URL, but only where it is used", async () => {
    const env = { STATE_DIR: state, LLM_API_KEY: "x", MODEL_MAIN: "m" };
    for (const url of ["127.0.0.1:1/v1", "localhost:1/v1", "..."]) {
        expect(() => createLlm(loadEnv({ ...env, LLM_BASE_URL: url }))).toThrow("LLM_BASE_URL must be an http(s) URL");
    }
    const providers = { local: { baseUrl: "http://localhost:1/v1", models: [{ id: "m" }] } };
    await writeFile(join(state, "models.json"), JSON.stringify({ providers }));
    expect(createLlm(loadEnv({ ...env, LLM_BASE_URL: "..." })).selection.ref).toBe("local/m");
});
