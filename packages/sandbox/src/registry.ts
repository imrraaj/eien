import { wrapBackend } from "./backend.ts";
import type { Sandbox, SandboxContext, SandboxFactory } from "./types.ts";

/** The sandbox drivers `SANDBOX_DRIVER` can name; all of them come from extensions. Mistakes here are configuration bugs and throw. */
export class SandboxRegistry {
    private readonly factories = new Map<string, SandboxFactory>();

    register(driver: string, factory: SandboxFactory): void {
        // The name is also a directory under STATE_DIR.
        if (!/^[a-z0-9][a-z0-9_-]*$/i.test(driver)) {
            throw new Error(`invalid sandbox driver name: "${driver}"`);
        }
        if (this.factories.has(driver)) {
            throw new Error(`sandbox driver "${driver}" is already registered`);
        }
        this.factories.set(driver, factory);
    }

    async create(driver: string, context: SandboxContext): Promise<Sandbox> {
        const factory = this.factories.get(driver);
        if (!factory) {
            const known = [...this.factories.keys()].join(", ") || "none";
            throw new Error(
                `unknown sandbox driver "${driver}" (available: ${known}). Is its extension in EXTENSIONS?`,
            );
        }
        return wrapBackend(driver, context, await factory(context));
    }
}
