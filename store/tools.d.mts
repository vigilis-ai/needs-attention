// The attention_publish input schema for the active world; see store/tools.mjs.
import type { NkRequest } from '../types'

export declare const publishSchema: (world: typeof import('../world/active.mjs').world) => Record<string, unknown>
export declare const briefPrompt: (world: typeof import('../world/active.mjs').world) => string
export declare const AUTH_FAILURE: RegExp
export declare const AUTH_HINT: string
export declare const authFailureReported: (output: string, failed: boolean) => boolean
export declare const awsCredentialAction: (command: string, output: string) => {
  kind: 'action'
  title: string
  ask: string
  blocked: string
  continues: string
  defer_consequence: string
  verify_command: string
  reuse_check: true
  domain: 'release-ops'
} | null
export declare const openActionForCheck: (requests: NkRequest[], lane: string, check: string) => NkRequest | undefined
export declare const credentialCardHint: (id: string) => string
export declare const itemsPrompt: string
export declare const ITEM_SCHEMA: Record<string, unknown>
export declare const ITEM_TOOL_DESCRIPTION: string
export declare const itemsText: (items: { id: string; text: string; lane?: string; accepted?: number; proposal?: string | null; unlisted?: number; left_out?: number }[], lane?: string) => string
export declare const LEFT_OUT_HEAD: string
export declare const leftOutText: (items: { id: string; text: string }[], withAnswer?: boolean) => string
