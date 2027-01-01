/**
 * Magpie plugin entry for Freebuff CLI.
 *
 * Magpie's loader calls every function export of the entry file as a plugin
 * factory. Keep this file free of other function exports (use the `_internal`
 * object for helpers).
 *
 * Provider id: freebuff-magpie
 * Model id:    freebuff (routes to the configured internal CLI model)
 */
export declare const PROVIDER = "freebuff-magpie";
export declare const MODEL_ID = "freebuff";
export interface FreebuffMagpieOptions {
    cliPath?: string;
    cwd?: string;
    timeout?: number;
    maxRetries?: number;
    /** Internal CLI model id or short alias (deepseek-v4.1-flash, ...). */
    model?: string;
    debug?: boolean;
}
declare function findCli(override?: string): string | null;
declare function messagesToPrompt(messages: unknown): string;
declare function toModel(id?: string, name?: string): Record<string, unknown>;
export declare const FreebuffMagpiePlugin: (_input?: unknown, options?: FreebuffMagpieOptions) => Promise<{
    config: (cfg: Record<string, any>) => Promise<void>;
    auth: {
        provider: string;
        maxConcurrency: number;
        methods: (import("./login.js").MagpieAuthMethod | {
            type: string;
            label: string;
            authorize: () => Promise<import("./login.js").BrowserSignInMethod>;
        })[];
        loader(getAuth: () => Promise<unknown> | unknown): Promise<{
            baseURL: string;
            apiKey: string;
            fetch(input: unknown, init?: {
                method?: string;
                body?: unknown;
            }): Promise<Response>;
        }>;
        usage(getAuth: () => Promise<unknown> | unknown): Promise<{
            plan: string;
            windows: never[];
            actions: {
                id: string;
                label: string;
                labels: {
                    en: string;
                    vi: string;
                };
                confirm: string;
                confirms: {
                    en: string;
                    vi: string;
                };
            }[];
        }>;
        action(getAuth: () => Promise<unknown> | unknown, _provider: string, input?: {
            id?: string;
        }): Promise<{
            message: string;
        }>;
    };
    provider: {
        id: string;
        models(providerConfig: Record<string, any> | undefined): Promise<Record<string, unknown>>;
    };
}>;
/** Non-function helpers (Magpie loader ignores non-function exports). */
export declare const _internal: {
    PROVIDER: string;
    MODEL_ID: string;
    BASE_URL: string;
    MODEL_CATALOG: import("./index.js").ModelCatalogEntry[];
    findCli: typeof findCli;
    messagesToPrompt: typeof messagesToPrompt;
    toModel: typeof toModel;
};
export {};
//# sourceMappingURL=magpie.d.ts.map