// Bundle entry of the legacy service (esbuild -> dist/services/legacy.js): its API role and its job groups.
import { bootService } from './serviceBoot'
import { catalog } from '../runtime/services/legacy'

bootService('legacy', catalog)
