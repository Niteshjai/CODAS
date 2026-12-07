# Use-case packs

Packs turn a customer's consented data into a result for a specific job. Each is a pure, versioned
function: every result states the model or methodology id and version that produced it, and the same
data always gives the same result. Results are decision support. They never approve, reject or advise.

| Pack | Endpoints | Key scope | Consent purpose |
|---|---|---|---|
| Lending (`lending-support`) | `POST /v1/customers/{customerId}/assessments` (asynchronous), `GET /v1/assessments/{assessmentId}`, `GET /v1/customers/{customerId}/assessments` | `score:read` | `credit_assessment` |
| Estate (`estate-report`) | `POST /v1/customers/{customerId}/estate-reports` (asynchronous), `GET /v1/estate-reports/{reportId}` (JSON or `?format=pdf`) | `estate:read` | `estate_planning` |
| Wealth (`wealth-summary`) | `GET /v1/customers/{customerId}/wealth` | `assets:read` | the purpose you pass |

## Asynchronous packs

Request the result, then wait for the `assessment.completed` or `estate_report.completed` webhook (or
poll the `links.self` URL). The request answers `202` with `status: queued`. Statuses are `queued`,
`running`, `completed`, `failed`, `cancelled` and `withdrawn`; the last means the consent ended and the
result was deleted. Work whose consent ended before it ran is cancelled, never computed.

Send feedback or open a dispute with `POST /v1/assessments/{id}/feedback` or
`POST /v1/estate-reports/{id}/feedback`. A dispute flags the result for human review.

## Narratives

Each result has a plain-language `narrative` with a `source`: `template` (fixed text) or `llm` (written
by the named model from pseudonymised, aggregated facts). The narrative never changes a score, band or
number. The sandbox always uses the deterministic template path.

## Sample responses

The samples below are produced by running the real pack functions on the deterministic sandbox
synthetic personas (see the sandbox notes in the quickstart). Every name, bank and number is invented.
Long arrays are shortened to their first entries to keep the page readable; the response schemas in
the reference list every field. Your sandbox values will differ in ids and timestamps.

<!-- generated:pack-samples -->
