// The shape every edge has; see edges/README.md.
export declare const edge: {
  name: string
  label: string
  connectorExample: string
  guardTools: RegExp | null
  probeUrl: string | null
  limits: { optionMax: number; maxOptions: number; briefMax: number } | null
  stats: boolean
  standIn?: boolean
}
