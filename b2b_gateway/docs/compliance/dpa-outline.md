# Data processing agreement: draft outline

**Draft for legal review. Not legal advice.** Statutory references are to be confirmed by counsel
against the Digital Personal Data Protection Act, 2023, the rules made under it, applicable RBI
directions for regulated entities and outsourcing, and CERT-In directions.

## 1. Parties and roles
- The Institution: data fiduciary (and, for Account Aggregator data, the FIU holding its own licence).
- AssetMap: data processor / technology service provider, acting only on documented instructions.

## 2. Subject matter, duration, nature and purpose
- Subject matter: processing of customers' financial information that the Institution provides, to
  return consolidated views, decision-support analyses and reports.
- Duration: the term of the services agreement, plus the deletion period in section 10.
- Purposes: only the purposes recorded in each consent (credit assessment, wealth advisory, estate
  planning, insurance advisory). Instructions are given through the API (consents, retention policy,
  erasure requests) and in writing.

## 3. Categories of data principals and data
- Data principals: the Institution's customers (pseudonymous to AssetMap).
- Data: account and holding details (no full account numbers), balances and values, categorised
  transactions (no narrations), insurance and liability details, self-declared property information.
- Not processed: Aadhaar, PAN, contact details, narrations (refused or dropped at ingestion), **except** in the
  optional bank statement analysis feature, where an uploaded statement, its account number (masked on read)
  and its narrations are stored encrypted for the organisation's statement retention period (ADR 0014).

## 4. Institution obligations
- Lawful basis and valid consent for each customer and purpose; notice to data principals.
- Accurate consent records and evidence held by the Institution; prompt revocation instructions.
- Its own regulatory approvals (e.g. FIU status), and decisions made on the outputs.

## 5. AssetMap obligations
- Process only on instructions; inform the Institution if an instruction appears unlawful.
- Confidentiality of personnel; access on a need-to-know basis.
- Security measures in Annex A (summarised from SECURITY.md and the controls mapping).
- Assist with data principal requests (access, correction, erasure, grievance) via the API.
- Assist with breach handling, impact assessments and audits.
- Data residency in India (data-residency.md), and no transfer outside India without prior written
  approval.

## 6. Sub-processors
- List with purpose and location (hosting, database, Redis, optional LLM provider). Prior notice of
  changes and a right to object. Flow-down of equivalent obligations.

## 7. Personal data breach
- Notification to the Institution without undue delay and within an agreed number of hours of
  becoming aware (TODO counsel: align with the Institution's own obligations to the Data Protection
  Board and CERT-In's reporting timelines).
- Content of the notice, cooperation, evidence preservation (audit export with chain verification).

## 8. Audits
- Audit log access for the Institution's auditors (scope `audit:read`, verified export).
- Reasonable on-site/document audits; reliance on third-party reports when available (none yet).

## 9. AI-assisted outputs
- The LLM is off by default; if enabled, only pseudonymised aggregates are sent, outputs never decide,
  usage is logged without content, and the provider is listed as a sub-processor.

## 10. Return and deletion
- On termination or instruction: erasure via the API with certificates; deletion from backups within
  the backup retention period; written confirmation.

## Annex A: technical and organisational measures
Reference SECURITY.md and docs/compliance/controls-mapping.md (including the listed gaps and their
remediation dates, to be agreed).
