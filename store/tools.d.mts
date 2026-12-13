// The attention_publish input schema for the active world; see store/tools.mjs.
export declare const publishSchema: (world: typeof import('../world/active.mjs').world) => Record<string, unknown>
export declare const briefPrompt: (world: typeof import('../world/active.mjs').world) => string
export declare const AUTH_FAILURE: RegExp
export declare const AUTH_HINT: string
