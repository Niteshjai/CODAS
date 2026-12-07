// Bundle entry of the family service (esbuild -> dist/services/family.js): its API role and its job groups.
import { bootService } from './serviceBoot'
import { catalog } from '../runtime/services/family'

bootService('family', catalog)
