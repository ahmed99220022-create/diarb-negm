# Vendored tesseract 5.1.1 (self-hosted OCR)

Supply-adv5 P1-1 closure (2026-12-21): the receipt-photo OCR no
longer loads any code or language data from a CDN. The worker that
receives the receipt photo runs only same-origin bytes pinned here.

| File | Upstream package |
|---|---|
| `tesseract.min.js`, `worker.min.js` | `tesseract.js@5.1.1` (`dist/`) |
| `tesseract-core-lstm.wasm.js`, `tesseract-core-simd-lstm.wasm.js` | `tesseract.js-core@5.1.1` |
| `lang/ara.traineddata.gz`, `lang/eng.traineddata.gz` | `@tesseract.js-data/{ara,eng}` `4.0.0_best_int` |

Only the LSTM cores are vendored: the frontend pins OEM to
LSTM_ONLY (1), so the worker requests exactly one of these two
files (SIMD when supported) and the `4.0.0_best_int` language data.

Provenance: every file was downloaded from jsDelivr and from unpkg
on 2026-12-21 and the two copies were byte-identical (sha256 in
`SHA256SUMS`, verified by `.github/ci/supplychain-check.sh` on
every CI run). The main script also loads with its sha384 SRI in
`frontend/index.html`. License: Apache-2.0 (`LICENSE`).

Updating: replace the whole directory with the new versioned
directory, regenerate `SHA256SUMS` from two independent sources,
update the SRI + paths in `frontend/index.html`, the inventory in
`.github/ci/frontend-cdn-deps.txt`, and re-test OCR on a real
receipt photo before publishing. Never edit a vendored file in
place — the hash check will (correctly) fail the gate.
