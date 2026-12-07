// Bundle entry of the public edge router (esbuild -> dist/services/edge.js). Imports no service
// code: it only needs the topology (runtime/serviceMap.ts) to route /api/* by prefix.
import { bootEntry } from './boot'

bootEntry({
  name: 'edge',
  defaultRole: 'edge',
  accepts: (role) => role.kind === 'edge',
  start: async () => { await (await import('../edge/edgeServer')).startEdge() },
})
