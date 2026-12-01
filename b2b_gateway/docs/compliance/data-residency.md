# Data residency

Requirement: all production customer data, and its processing, stay in India. This lists every
component the institution API uses and what is known about where it runs. "Unverified" means the
repository does not prove the region: check the live configuration before onboarding a production
institution.

| Component | Holds customer data? | Region | Status |
|---|---|---|---|
| PostgreSQL (production, `AZURE_DATABASE_URL`) | Yes | Azure; region set at provisioning | **Unverified**: confirm the server is in an India region (Central India / South India / West India) |
| Redis (`REDIS_URL`) | Transiently (counters, cached key records; no customer financial data) | The configured host is an Upstash URL | **Unverified**: confirm the region, or move to an India-region Redis (e.g. Azure Cache for Redis in India) |
| b2b_gateway compute | Yes, in memory while processing | Not deployed by CI yet | **To decide**: deploy in an India region next to the database |
| Consumer backend (Azure Web App) | Consumer data, not institution data | Azure; region set at provisioning | Unverified (outside this API) |
| LLM provider (Anthropic API) | Pseudonymised, aggregated figures only, when enabled | Processing location not in India and not verified | **Off by default.** Enable only with the institution's written approval, and after confirming the provider's processing location and data-retention terms (TODO verify with vendor docs/contract) |
| GitHub, GHCR, GitHub Actions | Source code and container images; CI uses synthetic data only | Outside India | Acceptable: no customer data |
| KMS (future) | Key-encryption keys | Not chosen | Choose an India-region key vault when implemented |
| Backups | Yes | Depends on the database service's backup configuration | **Unverified**: confirm backup storage region and geo-redundancy target |

Rules:
- No component outside India may receive customer data except the LLM under the conditions above.
- Sandbox uses synthetic data only (database-enforced vendor isolation), so sandbox infrastructure has no
  residency constraint from customer data.
