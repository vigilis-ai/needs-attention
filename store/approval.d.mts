import type { NkRequest } from '../types'
export declare const mayNeedApproval: (r: NkRequest, answer?: string) => boolean
export declare const ANSWER_THERE: string
export declare const whyItAsks: (r: NkRequest) => string
export declare const actsIn: (text: string) => Set<string>
