// Bundle entry of the commerce service (esbuild -> dist/services/commerce.js): its API role and its job groups.
import { bootService } from './serviceBoot'
import { catalog } from '../runtime/services/commerce'

bootService('commerce', catalog)
