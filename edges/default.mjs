// The edge for any broker that speaks the protocol (edges/README.md) and nothing more: no limits
// of its own, no figures, no probe URL (while the network is out, calls resume on the usual
// backoff instead), and the guard covers the answer tools of the connector the profile names.
export const edge = {
  name: 'default',
  label: 'the broker',
  connectorExample: '<connector name as /mcp lists it>',
  guardTools: null,
  probeUrl: null,
  limits: null,
  stats: false,
  standIn: false,
}
