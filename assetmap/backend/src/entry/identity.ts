// Bundle entry of the identity service (esbuild -> dist/services/identity.js): its API role and its job groups.
import { bootService } from './serviceBoot'
import { catalog } from '../runtime/services/identity'

bootService('identity', catalog)
