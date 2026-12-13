// The shape every world has; see world/README.md.
export declare const world: {
  name: string
  kinds: Array<{
    key: string; ledger?: string; describe?: string
    brief?: string; find?: string; url?: string; urlPrefix?: string; lane?: string; trailer?: string; ledgerIds?: string
    upper?: boolean; max?: number
  }>
  briefLinks: string | null
  linksNote?: string | null
  shellTools?: string[]
  corpusReview?: string | null
  domainRules: Array<[string, RegExp]>
  securityLane: RegExp | null
}
