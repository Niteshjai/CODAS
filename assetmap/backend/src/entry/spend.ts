// Bundle entry of the spend service (esbuild -> dist/services/spend.js): its API role and its job groups.
import { bootService } from './serviceBoot'
import { catalog } from '../runtime/services/spend'

bootService('spend', catalog)
