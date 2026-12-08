// Side-effect imports that register the Postgres job-queue processors (assessments, estate
// reports, webhook deliveries, statement processing). Anything that runs or drives jobs imports this module: the worker
// role, buildApp (so tests that call runNextJob find them) and the all-in-one process. A worker
// without these throws "No processor" and never dead-letters.
import '../packs/results.js'
import '../webhooks/webhooks.js'
import '../statements/service.js'
import '../statements/sets/service.js'
