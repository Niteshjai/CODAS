# Statement analyser: performance

**These are documented design goals and one measured result. They are not a promise, a service level or a
guarantee.** Performance on other hardware, with other files, under concurrent load or against the real
classifier will differ.

## Goal

A synthetic 50-page digital PDF statement (about 1,500 transactions) goes from upload to analysed, with
integrity signals computed, in **under 30 seconds** on a developer workstation of the class listed below,
one statement at a time. The target was set before measuring, as a round figure for a document of this
size; it has no basis in any customer's requirement.

## Method

`npm run statements:perf` (`src/cli/statementsPerf.ts`; `-- --runs N --pages N --write`) generates the file
with the sandbox statement generator and runs the real code path in one process against the local
Postgres and Redis: the upload service (consent check, type check, pass-through virus scan, sandboxed PDF
extraction with page renders, encrypted storage), then the queue jobs `statement_process` (parsing) and
`statement_analyse` (classification, analysis, integrity), each timed separately. It creates a throwaway
organisation and removes it.

What is **not** in the measurement:

- **Classification is stubbed.** The backend classifier is not reachable from this process, so a local
  fixed-answer stub labels every row. The network round trip to the backend and the time its rules and
  merchant lookups take are excluded. Expect the analyse stage to be slower with the real classifier.
- The virus scan is a pass-through (a real `clamd` adds its own time).
- The HTTP layer, request signing and rate limiting are not exercised.
- Only the first 30 pages are rendered to images, as in production; the other 20 are read for text only.
- One statement at a time, a warm process, a local database.

## Measured result

<!-- measured:start (written by npm run statements:perf -- --write) -->
Measured 2026-12-08 on: AMD Ryzen 7 5800HS with Radeon Graphics, 16 logical cores, 15.4 GB RAM, Windows_NT 10.0.26300 x64, Node v26.13.0; local Postgres and Redis on the same machine; the backend classifier replaced by a local stub.

File: a synthetic digital PDF, 50 pages, 1500 transactions, 127 KiB. 5 runs, outcome analysed (confidence 1).

| Stage | Median (s) | Max (s) |
| --- | --- | --- |
| Upload request (checks, sandboxed extraction, page renders, encrypted storage) | 8.1 | 9.5 |
| Parse job | 1.0 | 1.0 |
| Analyse job (classification stub, analysis, integrity) | 0.4 | 0.6 |
| **Total, upload to integrity** | **9.5** | **11.2** |

All 5 totals (s): 11.2, 9.5, 9.5, 9.3, 9.4.

OCR, one run: a 3-page scanned PDF took 11.3 s end to end (0.27 pages per second, upload and parse included, status needs_manual_review, confidence 0.687).
<!-- measured:end -->

The upload stage dominates because it unlocks and extracts the PDF and renders page images inside the
sandboxed worker.

## OCR

OCR is far slower than text extraction: roughly a quarter of a page per second on this machine (the figure
above is one run on a 3-page synthetic scan, upload and parsing of the file included). It says nothing about real
scans. Extrapolating linearly (an estimate, not a measurement), a 30-page scan, the OCR cap, would need about two
minutes, which is close to the 180 s allowed for the analysis step, so a long scan may end in
`STATEMENT_PARSE_TIMEOUT`. Treat scanned statements as slow and unpredictable.

## Reproducing

```
cd b2b_gateway
npm run statements:perf                # prints JSON
npm run statements:perf -- --write     # also rewrites the measured block of this file
```
