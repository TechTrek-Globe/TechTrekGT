---
name: deploy-verify
description: Use when building or deploying any TechTrekGT app (landing, finance, outpost, wayfinder, bourbon, bigworm) to Cloudflare, or when verifying a deploy that already happened. Covers build, deploy order, and live verification with real requests.
---

# Deploy and Verify (TechTrekGT)

Stack: pure JavaScript, no TypeScript. React 19, Vite 6, Tailwind 3.4. Hand-rolled router, React Context only. Workers ESM, positional D1 bindings.

## Rules
- `cd` into the app folder before any npm, Vite, or Wrangler command. Never run them from repo root.
- Deploy only on implementation turns. A question, review, or plan request never deploys.
- PowerShell 5.1 syntax only in commands. No `&&` chaining assumptions, no bash-isms.
- Never deploy with an unapplied remote D1 migration the code depends on. Migration first, deploy second.
- Secrets live in `.dev.vars` locally and Worker secrets remotely. Never commit, print, or echo a secret value.

## Sequence
1. `npm run build` in the app folder. A failed build stops the deploy. Report the exact error, do not work around it silently.
2. Run the app's test suite if one exists. Report pass and fail counts exactly.
3. Deploy with the app's established Wrangler command. Capture the Worker version ID from the output.
4. Verify live, always, with a real request to the production URL or API route the change touched:
   - Check HTTP status and the actual response body content, not just that it responded.
   - For UI changes, confirm the served asset hash or a visible string changed.
   - For API changes, exercise the changed route with a read, or a dry-run write where one exists.
5. A green build is not verification. If live verification cannot run, say "not verified" plainly and state what blocked it.

## Report
State: app, build result, test counts, Worker version ID, verification request and observed result. Separate pass, fail, partial, and not-verified. Never claim success from deploy output alone.
