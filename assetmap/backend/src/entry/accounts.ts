// Bundle entry of the accounts service (esbuild -> dist/services/accounts.js): its API role and its job groups.
import { bootService } from './serviceBoot'
import { catalog } from '../runtime/services/accounts'

bootService('accounts', catalog)
