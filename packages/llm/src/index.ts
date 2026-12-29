import { httpUrl } from "@eien/core";
import type { Env } from "@eien/core";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import type { Model, MutableModels } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
    loadModelsFile,
    loadSelectionFile,
    modelsPath,
    refOf,
    resolveSelection,
    saveSelection,
    selectionPath,
} from "./config.ts";
import type { ModelConfig, ModelSelection, ModelsFile, ProviderConfig } from "./config.ts";

export * from "./config.ts";

/** Provider id used for the legacy single-endpoint `.env` configuration. */
const PROVIDER_ID = "eien";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function openRouterHeaders(baseURL: string): Record<string, string> {
    return new URL(baseURL).hostname === "openrouter.ai"
        ? { "HTTP-Referer": "https://localhost", "X-Title": "eien", "X-OpenRouter-Title": "eien" }
        : {};
}

function modelFromConfig(
    provider: string,
    { baseUrl, headers = openRouterHeaders(baseUrl) }: ProviderConfig,
    model: ModelConfig,
    env: Env,
): Model<"openai-completions"> {
    return {
        id: model.id,
        name: model.name ?? model.id,
        api: "openai-completions",
        provider,
        baseUrl,
        // Sent from here; headers of the provider are not.
        headers,
        reasoning: model.reasoning ?? false,
        // Nothing here chooses a thinking level: leave it to the model instead of asking for none.
        thinkingLevelMap: { off: null },
        input: model.input ?? ["text"],
        cost: ZERO_COST,
        contextWindow: model.contextWindow ?? env.LLM_CONTEXT_WINDOW,
        maxTokens: model.maxTokens ?? env.LLM_MAX_TOKENS,
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    };
}

function apiKeyAuth(provider: string, config: ProviderConfig) {
    return {
        apiKey: {
            name: `${config.name ?? provider} API key`,
            resolve: async () => {
                const key = config.apiKey ?? (config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined);
                if (key === undefined) {
                    // pi-ai refuses to send a request without a key; servers that need none ignore it.
                    return { auth: { apiKey: "unused" }, source: "keyless" };
                }
                return { auth: { apiKey: key }, source: config.apiKeyEnv ?? "models.json" };
            },
        },
    };
}

/** The model the agent runs on when no JSON catalog is configured. */
function resolveModelId(env: Env): string {
    const id = env.MODEL_MAIN ?? env.LLM_MODEL;
    if (!id) {
        throw new Error("No model configured. Set MODEL_MAIN in .env, or create models.json.");
    }
    return id;
}

export interface Llm {
    models: MutableModels;
    catalog: ReadonlyArray<ModelSelection>;
    /** The active model; `/setmodel` changes it. */
    readonly selection: ModelSelection;
    /** Switch the active model, or return undefined when nothing matches. */
    select(input: string): ModelSelection | undefined;
    /** Providers whose `apiKeyEnv` names a variable that is not set; their requests go out without a usable key. */
    readonly missingKeys: ReadonlyArray<{ provider: string; variable: string }>;
    /** Models chosen earlier, or in `models.json`, that are not in the catalog. */
    readonly unknownModels: ReadonlyArray<string>;
    /** Persist a selection so it survives restarts. */
    remember(selection: ModelSelection): void;
}

/**
 * Build the provider registry from `models.json` (or the legacy env endpoint)
 * and restore the persisted model choice.
 */
export function createLlm(env: Env): Llm {
    const filePath = modelsPath(env);
    const listed = loadModelsFile(filePath);
    if (!listed && env.MODELS_PATH !== undefined) {
        throw new Error(`MODELS_PATH names ${filePath}, which does not exist.`);
    }
    const file = listed ?? catalogFromEnv(env);
    const models = createModels();
    const catalog: Array<ModelSelection> = [];

    for (const [providerId, config] of Object.entries(file.providers)) {
        models.setProvider(
            createProvider({
                id: providerId,
                name: config.name ?? providerId,
                baseUrl: config.baseUrl,
                auth: apiKeyAuth(providerId, config),
                models: config.models.map((model) => modelFromConfig(providerId, config, model, env)),
                api: openAICompletionsApi(),
            }),
        );
        for (const model of config.models) {
            catalog.push({ provider: providerId, modelId: model.id, ref: refOf(providerId, model.id) });
        }
    }
    // A remembered model may be gone from the catalog; the operator's choice comes next.
    const wanted = [loadSelectionFile(selectionPath(env)), file.selected].filter((ref) => ref !== undefined);
    const found = wanted.map((ref) => ({ ref, model: resolveSelection(ref, catalog) }));
    const initial = found.find(({ model }) => model !== undefined)?.model ?? catalog[0];
    if (!initial) {
        throw new Error(`${filePath} has no providers with models.`);
    }
    const unknownModels = found.flatMap(({ ref, model }) => (model === undefined ? [ref] : []));
    let selection: ModelSelection = initial;

    const missingKeys = Object.entries(file.providers).flatMap(([provider, { apiKey, apiKeyEnv }]) =>
        apiKey === undefined && apiKeyEnv !== undefined && !process.env[apiKeyEnv]
            ? [{ provider, variable: apiKeyEnv }]
            : [],
    );

    return {
        models,
        catalog,
        missingKeys,
        unknownModels,
        get selection() {
            return selection;
        },
        select(input) {
            const next = resolveSelection(input, catalog);
            if (next !== undefined) {
                selection = next;
            }
            return next;
        },
        remember(next) {
            saveSelection(selectionPath(env), next.ref);
        },
    };
}

/** The single endpoint the environment describes, as a catalog of one model. OpenRouter is the default. */
function catalogFromEnv(env: Env): ModelsFile {
    const id = resolveModelId(env);
    const baseUrl = env.LLM_BASE_URL ?? env.OPENROUTER_BASE_URL;
    // Checked here, not with the environment: with a models.json the setting is not used.
    if (!httpUrl.safeParse(baseUrl).success) {
        const variable = env.LLM_BASE_URL === undefined ? "OPENROUTER_BASE_URL" : "LLM_BASE_URL";
        throw new Error(`${variable} must be an http(s) URL.`);
    }
    // Its key is for OpenRouter only, not for whatever LLM_BASE_URL names.
    const forOpenRouter = env.LLM_BASE_URL === undefined || new URL(baseUrl).hostname === "openrouter.ai";
    const apiKey = env.LLM_API_KEY ?? (forOpenRouter ? env.OPENROUTER_API_KEY : undefined);
    if (!apiKey) {
        throw new Error(
            `No LLM API key configured. Set LLM_API_KEY${forOpenRouter ? " (or OPENROUTER_API_KEY)" : ""} in .env.`,
        );
    }
    return { providers: { [PROVIDER_ID]: { name: "eien", baseUrl, apiKey, models: [{ id }] } } };
}
