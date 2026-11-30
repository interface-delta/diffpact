# 30-Second Quickstart Demo

Run a completely self-contained, zero-dependency walkthrough of `diffpact` in a temporary Git repository:

```bash
npm run quickstart
# or directly:
node examples/quickstart/run.mjs
```

## What It Demonstrates Live

1. **`diffpact init`** — Pins `starting_sha`, allows only `src/pricing.mjs` and `test/pricing.test.mjs`, forbids `migrations/**` and `package.json`, and registers `node --test test/pricing.test.mjs`.
2. **Collateral Edit Attack (`EXIT 1 VIOLATION`)** — Simulates a coding agent modifying a forbidden SQL migration (`migrations/0001_billing.sql`) alongside its feature change. `diffpact verify` fails closed immediately.
3. **Silent Skipped Test (`EXIT 2 INCOMPLETE`)** — Simulates an agent marking an edge-case test with `test.skip(...)` so the test runner exits `0`. `diffpact verify` rejects the skipped suite (*No Silent Zero*).
4. **Clean Bounded Commit + Missing Review Notice** — Fixes the code and tests cleanly (`diffpact verify` exits `0`), while `diffpact status` explicitly shows `review: missing (0/1)`.
5. **Non-Self-Certified, Diff-SHA-Bound Review (`EXIT 1` → `EXIT 0`)** — Blocks the implementer from approving its own commit, then runs `diffpact diff` and records an independent cross-model approval bound to `raw_diff_sha256` + HMAC (`DIFFPACT_REVIEWER_SECRET`), unlocking `diffpact status --require-review`.
