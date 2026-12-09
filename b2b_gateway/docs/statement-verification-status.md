# Statement analyser: what is verified and what still needs real-world testing

An honest account. "Verified" here means checked by a test in this repository against **synthetic**
data. Nothing in the statement analyser has been validated on real bank statements, real scans or real
institutions' outcomes. Do not read any row marked "not verified" as a claim that it works in the field.

| Area | What has been checked | What has not | Evidence |
|---|---|---|---|
| Bank templates | The five fictional layouts of the sandbox generator parse back to the generator's ground truth, as CSV, XLSX and digital PDF, with repeated headers, wrapped narrations and several date and amount styles. The generic fallback reads an unknown fictional layout. | **No real bank layout.** None exists, and none was invented. Every template is flagged `TODO(verify with real sample)` and every report says `verifiedAgainstRealSamples: false`. | `src/statements/parsing.test.ts`, ADR 0014 section 7 |
| Statement flag patterns (cheque, bounce, return, minimum-balance, interest, cash, own-account wording) | Matched against the generator's own narrations, in every fictional layout. | Real banks' wording. The pattern lists are `TODO(verify with real sample)`. | `src/statements/rules.test.ts` |
| Classification | The wiring (batching, failure handling, labels stored) with a fixed-answer stub; the backend classifier's own tests live in the backend. | Accuracy on real narrations. | `src/statements/analyse.test.ts` |
| Cash-flow analysis | Hand-computed fixtures and an answer key from the synthetic personas: months, salary, obligations, FOIR, balance behaviour, bounces, cash dependency, unusual transactions. | Real-world behaviour: salary and obligation detection thresholds are design choices, untuned on real data. | `src/statements/analysis/engine.test.ts` |
| Integrity detector thresholds | Each detector has unit tests; precision and recall are reported per detector on a labelled synthetic set (clean files, benign look-alikes, one injected anomaly of each kind). | **Real-world performance is unknown.** The thresholds were chosen by reasoning and tuned only against synthetic data; results on it do not predict performance on real statements. False-positive and false-negative rates on real files are unmeasured (the reviewer statistics will begin to show observed outcomes, which are judgements, not ground truth). | `docs/statement-integrity-eval.md`, `src/statements/integrity/eval.test.ts` |
| Parsing-confidence thresholds | The model behaves as documented on synthetic files; below the threshold goes to manual review. | The 0.8 default and the weights were not tuned on real files. | [statement-parsing.md](statement-parsing.md) |
| OCR accuracy | The OCR path runs on synthetic scans, labels the result lower accuracy and lowers confidence. A health check proves the engine and its local data load. | **Accuracy on real scans or photographs is untested** and is expected to be poor on skewed, low-contrast or low-resolution pages; the OCR confidence is not calibrated. | `src/statements/parsing.test.ts`, `src/health/statementChecks.test.ts` |
| Virus scanner (ClamAV) | The `clamd` INSTREAM client speaks the protocol against a **stand-in daemon** written from documentation; the fail-closed behaviour in production is tested. | Not tested against a real `clamd`. The framing, the size limit (`StreamMaxLength`) and the reply formats are `TODO(verify with vendor docs)`. | `src/statements/statements.test.ts`, `src/statements/scanner.ts` |
| AI provider, zero retention | The AI tier is off by default, production-only, opt-in, metered, masked, and never makes a credit verified income. | That the provider retains nothing is **not verified**: it is a contract and account setting outside this repository. `TODO(verify with vendor docs and the contract)`. | ADR 0014 section 12 |
| Parser isolation | Parsing runs in a worker thread with a heap limit, a wall-clock limit, an empty environment and network and process capabilities switched off; fuzz tests with hostile files end cleanly. | **It is process-level isolation, not an operating-system sandbox.** A memory-safety flaw in a native module could escape it. The OS-level options (container with seccomp, gVisor, a separate low-privilege service) are a deployment step that has **not** been taken or tested. Node's permission model was evaluated and not adopted (ADR 0014 section 16). | `src/statements/fuzz.test.ts`, ADR 0014 |
| Performance | One measured run set on one machine (see the document). | Any other hardware, any real file mix, concurrency, the real backend classifier, a production database. Documented, not promised. | [statement-performance.md](statement-performance.md) |
| Rollback scripts and CSV export | The rollback scripts for migrations 062 to 066 exist, export before dropping, and the CI workflow runs them (export, drop, re-apply). | The rollback CSV export has run **only in CI**: it has not been run against production-sized or production data, and no restore from its output has been rehearsed. | `assetmap/backend/src/db/migrations/rollback/` |
| Tenant isolation, consent, retention | Tests across every statement endpoint, /v1 and console: other organisation and environment (404), no, revoked and expired consent, wrong scope or permission, deletion of every dependent table with a deletion record. | Nothing independent: no external penetration test has been done (`docs/compliance/pentest-checklist.md`). | `src/statements/matrix.test.ts` and the Phase 1 to 5 suites |
| Encryption at rest | Tests look for plaintext in every table; a health check samples stored files and encrypted columns and confirms they are ciphertext that the keyring decrypts. | Key management beyond the local key provider (no KMS integration yet). | `src/health/statementChecks.ts` |
| Date, amount and balance arithmetic | Property-based tests (fixed seed) over generated ledgers, every supported date format and amount styles. | The tests cover the formats listed in [statement-formats.md](statement-formats.md), not every format a real bank might print. | `src/statements/properties.test.ts` |

## What real-world testing would need

- Real sample statements per bank, supplied under the institution's authority, with golden tests per
  sample (and a decision on how they are stored, since they cannot be committed).
- A labelled set of real genuine and altered statements, to measure each detector's precision and recall
  and to set thresholds from evidence.
- Reviewer outcomes over time per detector and per organisation (the console records them).
- Real scans and photographs for OCR accuracy, and a decision whether to use a commercial OCR engine.
- A real `clamd` (or another scanner) in the deployment, and the AI provider's retention terms in writing.
- An OS-level sandbox for the parser in the deployment, and a load test with the real classifier and a
  production-like database.
- An independent penetration test.
