import { z } from "zod";
import { isTimeZone } from "./time.ts";

/** Treat empty / whitespace-only env values as unset. */
const emptyToUndefined = <T>(value: T): T | undefined =>
    typeof value === "string" && value.trim() === "" ? undefined : value;

const nonEmpty = z.string().trim().min(1);
const optionalNonEmpty = z.preprocess(emptyToUndefined, nonEmpty.optional());
const enumWithDefault = <const T extends readonly [string, ...Array<string>]>(values: T, fallback: T[number]) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- zod cannot see that a member of T is one of its values
    z.preprocess(emptyToUndefined, z.enum(values).default(fallback as never));
const textWithDefault = (fallback: string) =>
    z.preprocess(emptyToUndefined, z.string().trim().min(1).default(fallback));
const intWithDefault = (fallback: number) =>
    z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(fallback));

const commaSeparated = (fallback = "") =>
    z.preprocess(
        emptyToUndefined,
        z
            .string()
            .default(fallback)
            .transform((value) =>
                value
                    .split(",")
                    .map((item) => item.trim())
                    .filter(Boolean),
            ),
    );

/** Comma-separated Telegram user IDs -> string[] (numeric IDs only). */
const telegramUserIds = commaSeparated().pipe(z.array(z.string().regex(/^\d+$/, "must be a numeric Telegram user ID")));

/**
 * Environment schema. Secrets stay optional so infrastructure-only processes
 * can start without them; each process validates the subset it needs at
 * startup (e.g. the gateway requires the Telegram token and an LLM key).
 */
const envSchema = z.object({
    LOG_LEVEL: enumWithDefault(["debug", "info", "warn", "error"], "info"),
    STATE_DIR: textWithDefault("state"),
    /** The user's IANA time zone, for reminders and dates; defaults to the host's. */
    TIMEZONE: z.preprocess(
        emptyToUndefined,
        z
            .string()
            .trim()
            .refine(isTimeZone, "must be an IANA time zone such as Asia/Kolkata")
            .default(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    ),
    /** Control-plane memory file; defaults to STATE_DIR/memory.md. */
    MEMORY_PATH: optionalNonEmpty,
    MEMORY_MAX_BYTES: intWithDefault(64 * 1024),

    // Any OpenAI-compatible endpoint. OpenRouter is the default, and the legacy
    // OPENROUTER_* names are still read as fallbacks.
    LLM_BASE_URL: optionalNonEmpty,
    LLM_API_KEY: optionalNonEmpty,
    LLM_MODEL: optionalNonEmpty,
    LLM_CONTEXT_WINDOW: intWithDefault(128_000),
    LLM_MAX_TOKENS: intWithDefault(8192),
    OPENROUTER_API_KEY: optionalNonEmpty,
    OPENROUTER_BASE_URL: textWithDefault("https://openrouter.ai/api/v1"),

    MODEL_MAIN: optionalNonEmpty,
    /** JSON provider catalog; defaults to `<STATE_DIR>/models.json`. */
    MODELS_PATH: optionalNonEmpty,
    /** Where `/setmodel` remembers the active model; defaults to `<STATE_DIR>/model.json`. */
    MODEL_SELECTION_PATH: optionalNonEmpty,
    SYSTEM_PROMPT: optionalNonEmpty,
    /** Persona file; defaults to the repo's prompts/SOUL.md. */
    SOUL_PATH: optionalNonEmpty,

    TELEGRAM_BOT_TOKEN: optionalNonEmpty,
    ALLOWED_TELEGRAM_USER_IDS: telegramUserIds,

    SBX_NAME: textWithDefault("agent-1"),
    SBX_WORKDIR: textWithDefault("/work"),
    /** A driver registered by one of the EXTENSIONS. Drivers read their own settings. */
    SANDBOX_DRIVER: textWithDefault("docker"),
    /** Extension files or packages to load at startup. They run on the host with the gateway's privileges. */
    EXTENSIONS: commaSeparated("./extensions/docker"),
    MAX_AGENT_STEPS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(100).default(100)),

    EXA_MCP_URL: textWithDefault("https://mcp.exa.ai/mcp"),
    EXA_API_KEY: optionalNonEmpty,
});

export type Env = z.infer<typeof envSchema>;

/**
 * Validate process env and return a typed config object.
 * Throws on invalid config: a bad environment should fail fast at startup.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
    const parsed = envSchema.safeParse(source);
    if (!parsed.success) {
        const issues = parsed.error.issues
            .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
            .join("\n");
        throw new Error(`Invalid environment configuration:\n${issues}`);
    }
    return parsed.data;
}
