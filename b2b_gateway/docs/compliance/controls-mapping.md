# Controls mapping: implemented vs gap

**This is not a statement of compliance.** AssetMap is not certified against ISO/IEC 27001 and has not
had a SOC 2 examination. This table maps what the institution API (b2b_gateway) implements today to
the closest ISO/IEC 27001:2022 Annex A controls and SOC 2 Trust Services Criteria, so that gaps are
visible and an auditor has a starting point. Control references are indicative; confirm them with your
auditor. Organisational controls (policies, HR, physical security, supplier management) are mostly
outside a code repository and are listed as gaps unless evidence exists.

Status: **Implemented** (in code, tested) · **Partial** (some of it) · **Gap** (not done).

| # | Area | ISO 27001:2022 Annex A | SOC 2 TSC | Status | What exists (evidence) | Gap / next step (owner) |
|---|---|---|---|---|---|---|
| 1 | Information security policies | A.5.1 | CC1.1, CC5.3 | Gap | SECURITY.md (technical description) | Approved ISMS policy set, annual review (Management) |
| 2 | Roles and responsibilities | A.5.2, A.5.3 | CC1.3 | Partial | Processor/fiduciary roles in ADRs and DPA outline | Named security owner, segregation of duties for production access (Management) |
| 3 | Asset inventory | A.5.9 | CC6.1 | Partial | Data inventory in data-flow.md; encrypted-field registry | Inventory of infrastructure assets and owners (Engineering) |
| 4 | Data classification and handling | A.5.12, A.5.13 | C1.1 | Partial | PII guard; pseudonymous customers; thin webhook payloads | Written classification scheme and labelling (Security) |
| 5 | Access control (tenants) | A.5.15, A.8.3 | CC6.1, CC6.3 | Implemented | Forced RLS per org and environment, `b2b_app` role, `tenant_role_confined` and `rls_coverage` critical checks, isolation tests per resource | — |
| 6 | Authentication of API clients | A.5.17, A.8.5 | CC6.1, CC6.2 | Implemented | Hashed keys, scopes, expiry, rotation, revocation, IP allowlists, HMAC signing (ADR 0003) | mTLS option when an institution requires it (Engineering) |
| 7 | Privileged access (AssetMap staff) | A.8.2, A.5.18 | CC6.2, CC6.3 | Partial | Operator CLI records the operator in the audit log; platform pool only for platform operations | Named, MFA-protected production access; quarterly access reviews; just-in-time DB access (Ops) |
| 8 | Cryptography | A.8.24 | CC6.1, CC6.7 | Partial | AES-256-GCM field encryption with key ids and AAD; re-encryption job; envelope provider interface; HMAC for hashes and signatures | KMS-backed key storage (Azure Key Vault adapter not built; TODO verify vendor docs); key ceremony and rotation schedule (Security) |
| 9 | Secure development | A.8.25, A.8.28 | CC8.1 | Partial | Typed code, lint, tests (incl. contract and isolation tests), ADRs, CI gates | Threat modelling per feature, secure-code review checklist, SAST tool (Engineering) |
| 10 | Secrets management | A.8.24, A.5.17 | CC6.1 | Partial | Secrets only from env; pre-commit + CI secret scan; a committed third-party token was found and untracked (see incident note) | Secrets manager for all environments, history rewrite policy for leaks (Ops) |
| 11 | Vulnerability management | A.8.8 | CC7.1 | Partial | CI `npm audit` (high+) on production deps | Container image scanning, patch SLAs, pen test (Security) |
| 12 | Logging | A.8.15 | CC7.2 | Implemented (app) | Hash-chained, append-only audit log with key and consent ids; request ids; no PII in logs (redaction + guard) | Central log shipping and retention for platform logs (Ops) |
| 13 | Monitoring | A.8.16 | CC7.2, CC7.3 | Partial | Health checks (critical/advisory), audit-chain verification, `auth.rejected` events | Alerting on health, auth failures and rate-limit spikes; on-call (Ops) |
| 14 | Network security, SSRF | A.8.20, A.8.21 | CC6.6 | Partial | Webhook delivery checks addresses at connect time; https only; no redirects; vendor ledger | WAF/DDoS protection, egress allowlisting at the network layer (Ops) |
| 15 | Data leakage prevention | A.8.12, A.8.11 | C1.1 | Implemented (app) | Masking (last 4), narrations dropped, scope-filtered responses (schema serialisers drop undeclared fields), PII guard on LLM input/output | DLP on staff endpoints (Security) |
| 16 | Information deletion | A.8.10 | C1.2, P4.3 | Implemented | Consent-end deletion or anonymisation with grace period; verified erasure with certificate; result and log retention | Backups: deletion from backups within backup retention (Ops) |
| 17 | Privacy / PII protection | A.5.34 | P1–P8 | Partial | Consent records and enforcement, receipts, minimisation, erasure API, DPA outline | Legal review against the DPDP Act, 2023 and its rules; privacy notice templates for institutions (Legal) |
| 18 | Supplier relationships | A.5.19–A.5.22 | CC9.2 | Partial | Vendor registry (mock vs real), vendor-call ledger, LLM off by default | Supplier due diligence and contracts (LLM provider ZDR terms, Redis host, cloud) (Management) |
| 19 | Cloud services | A.5.23 | CC9.2 | Gap | — | Documented cloud configuration baseline and review (Ops) |
| 20 | Incident management | A.5.24–A.5.28 | CC7.3–CC7.5 | Partial | Incident runbook with playbooks; audit export for evidence | Exercise the runbook; regulator notification procedure confirmed with counsel (Security, Legal) |
| 21 | Business continuity, backups | A.5.29, A.5.30, A.8.13, A.8.14 | A1.2, A1.3 | Gap | Rollback scripts export data before destructive changes | Backup policy, restore tests, RTO/RPO targets (Ops) |
| 22 | Change management | A.8.32 | CC8.1 | Partial | PR-based changes, CI gates, migrations with tested rollbacks | Approval rules on `main`, production change log (Engineering) |
| 23 | Test data | A.8.33 | CC8.1 | Implemented | Synthetic sandbox personas; sandbox cannot reach real vendors or consumer data (DB-enforced) | — |
| 24 | Capacity, availability | A.8.6 | A1.1 | Partial | Rate limits, quotas, fair job queue, circuit breakers; queue backlog health checks and public status data; load test with documented results (`docs/load-test-results.md`); design targets (`docs/slo.md`) | Production monitoring and alerting, capacity plan from production measurements, multi-instance and failover tests (Engineering, Ops) |
| 25 | People controls | A.6.1–A.6.8 | CC1.4 | Gap | — | Screening, training, NDAs, disciplinary process (HR) |
| 26 | Physical security | A.7.x | CC6.4 | Gap (inherited) | Hosted on cloud providers | Collect provider attestations (Management) |
| 27 | Data residency | A.5.31, A.5.34 | P / contractual | Partial | data-residency.md lists every component | Verify region of each component; move any non-India component holding customer data (Ops) |

| 28 | Bank statement analyser: storage and encryption | A.8.24, A.8.10 | CC6.1, CC6.7 | Implemented (app) | Per-statement data key wrapped by the field key (rotation re-wraps it), AES-256-GCM chunks bound by AAD to tenant, statement and position; narrations, references, merchants, results and reviewer notes field-encrypted; the `statement_encryption` health check samples stored files and columns (ADR 0014) | KMS-backed keys (see row 8) (Security) |
| 29 | Bank statement analyser: access, consent, retention | A.5.15, A.5.34, A.8.10 | CC6.1, C1.2, P4.3 | Implemented (app) | Forced RLS on every statement table, 404 across organisations and environments, consent checked on every endpoint, per-organisation retention (default 30 days) with automatic deletion of every dependent row and a deletion record, deletion on consent end and erasure; `src/statements/matrix.test.ts` attacks every endpoint | Backups hold deleted data until backup expiry (row 21) (Ops) |
| 30 | Bank statement analyser: untrusted file handling | A.8.7, A.8.26, A.8.28 | CC6.8, CC7.1 | Partial | Size, page, row, time and memory limits; type by content; virus-scan hook that fails closed in production; parsing in a worker thread with no secrets, network or subprocesses; generated hostile-file fuzz corpus and a fixed-seed randomised run | **No OS-level sandbox** (container seccomp, gVisor or a separate low-privilege service); the `clamd` client is untested against a real daemon (TODO verify with vendor docs); no real scanner configured in this repository (Ops, Security) |
| 31 | Bank statement analyser: monitoring | A.8.16 | CC7.2 | Partial | Advisory health checks for queue depth, OCR availability and the retention sweep (age of the last run, statements past `retention_until`); a critical check for storage encryption (run by `npm run health-check`) | Alerting on these checks, and a retention-sweep run record beyond the last-success marker in Redis (Ops) |
| 32 | Bank statement analyser: responsible output | A.5.34 | P5, P6 | Partial | Integrity output is risk signals for human review with possible benign causes, never a decision; a wording test fails on decision or accusation words in output and institution docs; reviewer outcomes and overrides are audited | Validation on real statements (none exists); guidance acceptance by institutions is contractual (Legal, Product) |

## Incident note recorded during this work

The secret scan found a third-party tool token (Kilo Code, `.kilocode/task_history.json`) committed to the
repository. The file is no longer tracked, but the token remains in git history: it must be revoked by its
owner. Treat as a security incident per the runbook (scenario "secret committed to the repository").
