// Startup of a service bundle: its API role and its job groups (see boot.ts). Not imported by the edge
// entry, so the edge bundle carries no HTTP-app, database or queue code.
import type { Role } from '../runtime/role'
import type { ServiceCatalog } from '../runtime/registry'
import { bootEntry } from './boot'

/** Entry of one API service: its API role and its job groups. */
export function bootService(name: string, catalog: ServiceCatalog): void {
  bootEntry({
    name,
    defaultRole: `api:${name}`,
    catalog,
    accepts: (role) => (role.kind === 'api' && role.name === name) || (role.kind === 'jobs' && role.group.service === name),
    start: async (role) => {
      const processes = await import('../runtime/processes')
      return role.kind === 'jobs' ? processes.runJobGroup(role) : processes.runApi(role as Extract<Role, { kind: 'api' }>)
    },
  })
}
