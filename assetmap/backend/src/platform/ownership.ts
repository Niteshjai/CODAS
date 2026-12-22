// Table and module ownership map for the microservices split (see docs/microservices-plan.md).
// Pure data and pure functions: no side-effect imports, safe to load from tests and scripts.

export const SERVICES = ['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'] as const;
export type ServiceName = (typeof SERVICES)[number];
/** platform = shared infrastructure tables/code; gateway = the B2B gateway's tables. */
export type Owner = ServiceName | 'platform' | 'gateway';
export type ModuleOwner = Owner | 'kit';

const OWNER_TABLES: Record<Owner, string[]> = {
  identity: [
    'users', 'sessions', 'refresh_tokens', 'user_two_factor', 'pending_2fa_sessions',
    'two_factor_backup_codes', 'two_factor_audit_log', 'trusted_devices', 'user_erasures',
  ],
  accounts: [
    'consents', 'asset_snapshots', 'asset_snapshots_aa', 'financial_accounts', 'investment_holdings',
    'transactions', 'canonical_assets', 'asset_anomalies', 'asset_dedup_log', 'agent_runs',
    'agent_run_steps', 'land_records', 'land_mutations', 'land_encumbrances', 'land_sync_log',
    'insurance_policies', 'insurance_gap_analysis', 'manual_assets', 'manual_asset_value_history',
    'net_worth_history', 'networth_monthly', 'dormant_accounts', 'nominee_status', 'reports',
    'user_alerts', 'alert_preferences', 'notification_state', 'benefit_dismissals', 'benefit_events',
  ],
  spend: [
    'classified_transactions', 'category_budgets', 'merchant_category_map', 'merchant_category_votes',
    'monthly_spend_summary', 'spend_insights', 'spend_needs_profiles', 'spend_alert_log', 'org_merchant_memory',
  ],
  legacy: [
    'estate_cases', 'wills', 'will_allocations', 'will_beneficiaries', 'nominee_profiles',
    'nominee_update_batches', 'nominee_update_tasks', 'nominee_task_timeline', 'nomination_requests',
    'recovery_cases', 'recovery_documents', 'recovery_fee_agreements', 'recovery_notifications',
    'recovery_revenue', 'recovery_timeline', 'unclaimed_search_requests', 'unclaimed_assets_found',
    'user_documents', 'digilocker_connections',
  ],
  family: [
    'family_activity_feed', 'family_goal_contributions', 'family_goals', 'family_networth_snapshots',
    'family_vault_members', 'family_vaults', 'ancestral_offline_guides', 'ancestral_search_results',
    'ancestral_searches',
  ],
  commerce: [
    'plans', 'plan_features', 'feature_usage', 'user_subscriptions', 'subscription_payments',
    'promo_codes', 'loan_assessments', 'loan_lenders', 'loan_score_history', 'loan_scorecards',
    'lender_score_requests', 'hard_rejection_rules', 'support_tickets', 'support_messages',
    'waitlist_signups',
  ],
  platform: ['audit_logs', '_migrations_tracker'],
  // The 009 legacy partner tables; everything in schema b2b is gateway by rule (see ownerOfTable).
  gateway: [
    'b2b_api_keys', 'b2b_clients', 'b2b_user_consents', 'b2b_webhook_deliveries', 'b2b_webhook_endpoints',
  ],
};

export const TABLE_OWNERS: Record<string, Owner> = (() => {
  const out: Record<string, Owner> = {};
  for (const owner of Object.keys(OWNER_TABLES) as Owner[]) {
    for (const t of OWNER_TABLES[owner]) {
      if (out[t]) throw new Error(`table ${t} listed under two owners`);
      out[t] = owner;
    }
  }
  return out;
})();

/**
 * Postgres schema that holds an owner's tables (migration 056): one schema per service plus
 * `platform`. The gateway keeps its own schemas (b2b, b2b_legacy) and is not listed.
 */
export const SERVICE_SCHEMAS = [...SERVICES, 'platform'] as const;
export type ServiceSchema = (typeof SERVICE_SCHEMAS)[number];

/** Tables that stay in `public`: the migrator's own bookkeeping. */
export const PUBLIC_TABLES: readonly string[] = ['_migrations_tracker'];

/**
 * Connection search_path for every backend process and the agent worker: service schemas first so
 * an unqualified table name resolves to the real table, `public` last (it holds only the temporary
 * compatibility views until phase M7, and _migrations_tracker).
 */
export const SEARCH_PATH: string = [...SERVICE_SCHEMAS, 'public'].join(', ');

/** Schema where a table lives after migration 056, or undefined for tables that stay put. */
export function schemaOfTable(table: string): ServiceSchema | undefined {
  const owner = TABLE_OWNERS[table.toLowerCase()];
  if (!owner || owner === 'gateway' || PUBLIC_TABLES.includes(table)) return undefined;
  return owner;
}

const ALL_OWNERS = new Set<string>([...SERVICES, 'platform', 'gateway']);

/**
 * Owner of a table, or undefined when unknown. Accepts an optional schema qualifier: schema b2b is
 * the gateway, a schema named after an owner (identity, accounts, ...) belongs to that owner,
 * schema public/none is looked up in TABLE_OWNERS. outbox_events/inbox_events are per-service
 * infrastructure tables owned by platform.
 */
export function ownerOfTable(name: string): Owner | undefined {
  const clean = name.replace(/"/g, '').toLowerCase();
  const dot = clean.indexOf('.');
  if (dot >= 0) {
    const schema = clean.slice(0, dot);
    const table = clean.slice(dot + 1);
    if (schema === 'b2b' || schema === 'b2b_legacy') return 'gateway';
    if (ALL_OWNERS.has(schema)) return schema as Owner;
    if (schema !== 'public') return undefined;
    return TABLE_OWNERS[table];
  }
  if (clean === 'outbox_events' || clean === 'inbox_events') return 'platform';
  return TABLE_OWNERS[clean];
}

// Module ownership. A rule key matches a src-relative path (no extension) when it equals the path
// or is a directory prefix of it ("auth" matches "auth/otpService"). The longest matching key wins.
// 'agent-worker' is the headless worker package (assetmap/agent-worker/src), part of accounts.
export const MODULE_OWNERS: Record<ModuleOwner, string[]> = {
  identity: [
    'auth', 'routes/auth', 'routes/twoFactor', 'routes/settings', 'routes/logs', 'routes/prelaunch', 'cron/twoFactorSweeper',
    'services/aadhaar', 'services/uidai.service', 'services/uidaiCrypto', 'services/otpGuard',
    'services/otpStore', 'services/sessionStore', 'services/tokenService', 'services/accountSettings',
    'services/pan', 'models/user', 'config/jwt', 'identity', 'cron/erasureReconciler',
    'runtime/services/identity', 'entry/identity',
  ],
  accounts: [
    'agent', 'agent-worker', 'manual', 'db/queries', 'accounts',
    'routes/consent', 'routes/assets', 'routes/land', 'routes/insurance', 'routes/benefits', 'routes/manual',
    'routes/reports', 'routes/alerts', 'routes/notifications', 'routes/agent',
    'models/assetSnapshot', 'models/consent', 'models/financialAccount', 'models/insurancePolicy',
    'models/investmentHolding', 'models/landRecord', 'models/transaction',
    'services/aaTransactions', 'services/accountAggregator', 'services/alertService',
    'services/assetDetail', 'services/assetReport', 'services/consentHealth',
    'services/dormantAccountFinder', 'services/insuranceGapFinder', 'services/insurancePolicies',
    'services/landCache', 'services/landRegistry', 'services/netWorthTracker', 'services/nomineeChecker',
    'services/notificationCenter',
    'workers/landSyncWorker', 'workers/assetChangeWorker', 'workers/netWorthSnapshotWorker',
    'runtime/services/accounts', 'entry/accounts',
  ],
  spend: ['spend', 'classifier', 'routes/spend', 'workers/classifierWorker', 'runtime/services/spend', 'entry/spend'],
  legacy: [
    'legacy', 'nominee', 'recovery', 'routes/estate', 'routes/documents', 'routes/will', 'routes/nominee',
    'routes/recovery', 'routes/unclaimed', 'models/estateCase', 'models/unclaimedAsset',
    'services/willBuilder', 'services/unclaimedAssets', 'services/documentVault',
    'services/documentStore', 'services/digilocker',
    'workers/unclaimedSyncWorker', 'workers/nomineeVerificationWorker', 'cron/statusSweeper',
    'runtime/services/legacy', 'entry/legacy',
  ],
  family: ['family', 'ancestral', 'routes/family', 'routes/ancestral', 'workers/familySnapshotWorker', 'workers/ancestralSearchWorker', 'runtime/services/family', 'entry/family'],
  commerce: [
    'commerce', 'billing', 'plans', 'scoring', 'routes/plans', 'routes/support', 'routes/waitlist', 'routes/loan', 'routes/scoring',
    'services/loanEligibility', 'services/supportService',
    'runtime/services/commerce', 'entry/commerce',
  ],
  platform: ['services/auditLogger', 'models/auditLog', 'platform'],
  gateway: [],
  kit: [
    'shared', 'utils', 'config/env', 'config/roles', 'db/connection', 'middleware', 'runtime', 'edge', 'entry', 'ai',
    'telemetry', 'index', 'workers/queues', 'workers/redisConnection', 'validators', 'controllers',
    'scripts',
  ],
};

const MODULE_INDEX: Array<{ key: string; owner: ModuleOwner }> = [];
const seenKeys = new Map<string, ModuleOwner>();
for (const owner of Object.keys(MODULE_OWNERS) as ModuleOwner[]) {
  for (const key of MODULE_OWNERS[owner]) {
    if (seenKeys.has(key)) throw new Error(`module rule ${key} listed under ${seenKeys.get(key)} and ${owner}`);
    seenKeys.set(key, owner);
    MODULE_INDEX.push({ key, owner });
  }
}
MODULE_INDEX.sort((a, b) => b.key.length - a.key.length);

/** Owner of a src-relative module path (no extension, forward slashes), or undefined if no rule matches. */
export function ownerOfModule(relPath: string): ModuleOwner | undefined {
  const p = relPath.replace(/\\/g, '/').replace(/\.(ts|js|json)$/, '');
  for (const r of MODULE_INDEX) {
    if (p === r.key || p.startsWith(r.key + '/')) return r.owner;
  }
  return undefined;
}
