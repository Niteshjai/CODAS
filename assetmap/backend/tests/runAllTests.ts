import 'dotenv/config';

import { runner } from './testFramework';
import { pool, kvStore, connectRedis } from '../src/db/connection';

// Import all test suites
import { registerTotpServiceTests } from './auth/totpService.test';
import { registerOtpServiceTests } from './auth/otpService.test';
import { registerBackupCodeServiceTests } from './auth/backupCodeService.test';
import { registerTrustedDeviceServiceTests } from './auth/trustedDeviceService.test';
import { registerTwoFactorAuthTests } from './auth/twoFactorAuth.test';
import { registerAlertServiceTests } from './services/alertService.test';
import { registerOtpGuardAndStoreTests } from './services/otpGuardAndStore.test';
import { registerSessionStoreTests } from './services/sessionStore.test';
import { registerAuditLoggerTests } from './services/auditLogger.test';
import { registerLoanEligibilityTests } from './services/loanEligibility.test';
import { registerLoanScoringInputsTests } from './services/loanScoringInputs.test';
import { registerPartnerInternalApiTests } from './services/partnerInternalApi.test';
import { registerStatementClassifyApiTests } from './services/statementClassifyApi.test';
import { registerOrgMerchantMemoryTests } from './services/orgMerchantMemory.test';
import { registerEncryptionAndValidatorsTests } from './utils/encryptionAndValidators.test';
import { registerNetWorthTrackerTests } from './services/netWorthTracker.test';
import { registerInsuranceGapFinderTests } from './services/insuranceGapFinder.test';
import { registerDormantAndNomineeTests } from './services/dormantAndNominee.test';
import { registerWillBuilderTests } from './services/willBuilder.test';
import { registerFamilyVaultTests } from './services/familyVault.test';
import { registerAssetReportTests } from './services/assetReport.test';
import { registerAaTransactionsTests } from './services/aaTransactions.test';
import { registerClientIpTests } from './services/clientIp.test';
import { registerSupportServiceTests } from './services/supportService.test';

import { registerAccountSettingsTests } from './services/accountSettings.test';
import { registerNotificationCenterTests } from './services/notificationCenter.test';
import { registerSpendAiTests } from './services/spendAi.test';
import { registerAgentRunsTests } from './services/agentRuns.test';
import { registerAgentDataReaderTests } from './services/agentDataReaders.test';
import { Queue } from 'bullmq';
import { getRedisConnection } from '../src/workers/redisConnection';
import { registerRedisConnectionTests } from './runtime/redisConnection.test';
import { setAgentQueueForTests, AgentQueueLike } from '../src/agent/agentRuns';
import { registerDocumentVaultTests } from './services/documentVault.test';
import { registerConsentRenewalTests } from './services/consentRenewal.test';
import { registerDevConsentTests } from './services/devConsent.test';
import { registerMultiConsentAssetsTests } from './services/multiConsentAssets.test';
import { registerAssetDetailTests } from './services/assetDetail.test';
import { registerSetuNotificationTests } from './services/setuNotifications.test';
import { registerSetuFiTypesTests } from './services/setuFiTypes.test';
import { registerInsuranceCoverTests } from './services/insuranceCover.test';
import { registerSpendAlertTests } from './services/spendAlerts.test';
import { registerSpendAccountsSplitTests } from './services/spendAccountsSplit.test';
import { registerBackgroundWorkerTests } from './services/backgroundWorkers.test';
import '../src/runtime/catalog'; // registers every service's code (what index.ts does for SERVICE=all)
import { registerRuntimeCatalogTests } from './runtime/catalog.test';
import { registerServiceBundleTests } from './runtime/serviceBundles.test';
import { registerJobLockTests } from './runtime/jobLock.test';
import { registerQueueProducerTests } from './runtime/queues.test';
import { registerAiHealthSharedTests } from './runtime/aiHealthShared.test';
import { registerHttpAppTests } from './runtime/httpApp.test';
import { registerEdgeRouterTests } from './runtime/edgeRouter.test';
import { registerServiceCallTests } from './runtime/serviceCalls.test';
import { registerDataOwnershipTests } from './runtime/dataOwnership.test';
import { registerServiceRolesTests } from './runtime/serviceRoles.test';
import { registerEventBusTests } from './runtime/eventBus.test';
import { registerIdentityApiTests } from './identity/identityApi.test';
import { registerPrelaunchGateTests } from './identity/prelaunchGate.test';
import { buildApiApp } from '../src/runtime/httpApp';
import { registerUserErasureTests } from './runtime/userErasure.test';
import { registerEntitlementsTests } from './commerce/entitlements.test';
import { registerWaitlistTests } from './commerce/waitlist.test';
import { registerLegacyAssetsApiTests } from './legacy/assetsAndLegacyApi.test';
import { registerUnclaimedAssetsTests } from './legacy/unclaimedAssets.test';
import { registerRecoveryCaseRouteTests } from './legacy/recoveryCaseRoutes.test';
import { registerDigilockerConnectTests } from './legacy/digilockerConnect.test';
import { registerDigilockerPullTests } from './legacy/digilockerPull.test';
import { registerLandRegistryTests } from './services/landRegistry.test';
import { registerGovtBenefitsTests } from './services/govtBenefits.test';
import { registerBenefitCardsTests } from './services/benefitCards.test';
async function main() {
  // Dev mock-data seeding (services/accountAggregator.ts) would give every new test user data;
  // devConsent.test.ts turns it on where it is under test.
  process.env.DEV_MOCK_DATA = 'false';
  // Never reach Setu from a test, whatever keys .env holds: outside MOCK_MODE, createConsentRequest
  // calls Setu and only falls back to a mock consent when that fails. Port 9 refuses at once.
  process.env.SETU_AA_BASE_URL = 'http://127.0.0.1:9';
  const startTime = Date.now();

  // Use real Redis when it's reachable (as the app does), so Lua-script paths (token rotation,
  // counters) are exercised; in development connectRedis falls back to the memory store.
  await connectRedis().catch(() => false);

  // Code under test (AA fetch, land, unclaimed) queues agent runs. Send them to a throwaway queue
  // so a running agent worker never picks up a test user's job; it is obliterated at the end.
  const agentTestQueue = new Queue(`asset-orchestration-test-run-${process.pid}`, {
    connection: getRedisConnection(), skipVersionCheck: true,
  } as any);
  agentTestQueue.on('error', () => {});
  setAgentQueueForTests(agentTestQueue as unknown as AgentQueueLike);

  // Code under test reads user data through identity's internal API (platform/identityClient.ts),
  // and settings/preferences through accounts and commerce. Host those three services in this
  // process (never listening) so the service client dispatches to them in-process; the other
  // services stay unreachable, as the service-call tests expect.
  const internalApp = await buildApiApp({ services: ['identity', 'accounts', 'commerce', 'legacy', 'spend', 'family'], logger: false });

  // Register all suites
  registerTotpServiceTests();
  registerOtpServiceTests();
  registerBackupCodeServiceTests();
  registerTrustedDeviceServiceTests();
  registerTwoFactorAuthTests();
  registerAlertServiceTests();
  registerOtpGuardAndStoreTests();
  registerSessionStoreTests();
  registerRedisConnectionTests();
  registerAuditLoggerTests();
  registerLoanEligibilityTests();
  registerLoanScoringInputsTests();
  registerEncryptionAndValidatorsTests();
  registerNetWorthTrackerTests();
  registerInsuranceGapFinderTests();
  registerDormantAndNomineeTests();
  registerWillBuilderTests();
  registerFamilyVaultTests();
  registerAssetReportTests();
  registerAaTransactionsTests();
  registerClientIpTests();
  registerSupportServiceTests();
  registerAccountSettingsTests();
  registerNotificationCenterTests();
  registerSpendAiTests();
  registerAgentRunsTests();
  registerAgentDataReaderTests();
  registerDocumentVaultTests();
  registerConsentRenewalTests();
  registerDevConsentTests();
  registerMultiConsentAssetsTests();
  registerAssetDetailTests();
  registerSetuNotificationTests();
  registerSetuFiTypesTests();
  registerInsuranceCoverTests();
  registerSpendAlertTests();
  registerSpendAccountsSplitTests();
  registerBackgroundWorkerTests();
  registerRuntimeCatalogTests();
  registerServiceBundleTests();
  registerJobLockTests();
  registerQueueProducerTests();
  registerAiHealthSharedTests();
  registerHttpAppTests();
  registerEdgeRouterTests();
  registerServiceCallTests();
  registerDataOwnershipTests();
  registerServiceRolesTests();
  registerEventBusTests();
  registerIdentityApiTests();
  registerPrelaunchGateTests();
  registerUserErasureTests();
  registerEntitlementsTests();
  registerWaitlistTests();
  registerLegacyAssetsApiTests();
  registerUnclaimedAssetsTests();
  registerRecoveryCaseRouteTests();
  registerDigilockerConnectTests();
  registerDigilockerPullTests();
  registerLandRegistryTests();
  registerPartnerInternalApiTests();
  registerStatementClassifyApiTests();
  registerOrgMerchantMemoryTests();
  registerGovtBenefitsTests();
  registerBenefitCardsTests();

  // Execute all tests
  const { totalPassed, totalFailed, suites } = await runner.run();
  const totalDuration = ((Date.now() - startTime) / 1000).toFixed(2);

  // Summary Report
  console.log('\n======================================================');
  console.log('                   TEST RESULTS SUMMARY               ');
  console.log('======================================================');
  
  suites.forEach(s => {
    const statusIcon = s.failed === 0 ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
    console.log(` ${statusIcon}  ${s.suiteName.padEnd(50)} (${s.passed}/${s.total}) in ${s.durationMs}ms`);
  });

  console.log('------------------------------------------------------');
  console.log(` Total Suites:  ${suites.length}`);
  console.log(` Total Tests:   ${totalPassed + totalFailed}`);
  console.log(` \x1b[32mPassed:        ${totalPassed}\x1b[0m`);
  if (totalFailed > 0) {
    console.log(` \x1b[31mFailed:        ${totalFailed}\x1b[0m`);
  } else {
    console.log(` Failed:        0`);
  }
  console.log(` Time Elapsed:  ${totalDuration}s`);
  console.log('======================================================\n');

  // Teardown connections cleanly
  try {
    setAgentQueueForTests(null);
    // Bounded: with Redis unreachable BullMQ would wait for it indefinitely
    await Promise.race([
      agentTestQueue.obliterate({ force: true }).catch(() => {}).then(() => agentTestQueue.close()).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
  } catch (e) {}
  try { await internalApp.close(); } catch (e) {}
  try {
    await pool.end();
    if (typeof (kvStore as any).quit === 'function') {
      await (kvStore as any).quit();
    } else if (typeof (kvStore as any).disconnect === 'function') {
      await (kvStore as any).disconnect();
    }
  } catch (e) {}

  process.exit(totalFailed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('\n\x1b[31mFATAL TEST ERROR:\x1b[0m', err);
  process.exit(1);
});
