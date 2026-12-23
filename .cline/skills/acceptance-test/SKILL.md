---
name: acceptance-test
description: Use when Jon provides a numbered acceptance test list, asks to verify a build or deploy, or asks whether a claimed fix actually works. Covers exact execution, evidence-based reporting, and restoring test edits.
---

# Acceptance Testing

## Execute exactly
- Run the tests as written, in order, against the real system named in the list (production, local, or a specific build). Do not substitute a similar check.
- A unit test passing is not a live check passing. If the list says live, test live.
- Verify each item on its own page, record, or response. A snapshot, summary, or earlier report is not identification or proof.
- Read error output whole before concluding. State what was verified and what was inferred, separately.

## Report honestly
- Separate results into pass, fail, partial, and not-verified. Never merge partial or not-verified into pass.
- Give exact observed values: status codes, counts, prices, version IDs, timestamps. "Looks good" is not a result.
- Challenge prior PASS claims independently, including your own. A fallback or stripped baseline comparing equal to itself proves nothing.
- If a test cannot run, say why and what would unblock it. Do not quietly skip it.

## Leave no trace
- Test edits are restored exactly after verification, and the restore is proven with a read.
- Nothing is saved, published, sent, bought, or deleted beyond what the test list authorizes.
- Residue Jon has said to leave as is stays as is. Do not clean up on your own call.
- Report the saved-and-reverted ledger: what was written during testing, what was restored, what net change remains.
