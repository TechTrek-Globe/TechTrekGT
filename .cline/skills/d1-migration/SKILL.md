---
name: d1-migration
description: Use for any Cloudflare D1 schema change in TechTrekGT - new tables, columns, indexes, constraints, or data backfills in finance, outpost, wayfinder, or bourbon. Covers migration authoring, local apply, remote apply approval, and post-migration verification.
---

# D1 Migration Protocol (TechTrekGT)

Databases: finance-os-db, outpost-db, wayfinder-db, personal-budget-db. Each app owns its database. Never cross-write.

## Before writing SQL
1. Read the target app's `docs/04_state.md` for current schema version and pending migrations.
2. Check the app's migrations folder for the highest existing migration number. Yours is next. Never reuse or renumber.
3. SQLite limits: `ALTER TABLE` cannot modify CHECK constraints or drop most constraints. Changing a CHECK means a table rebuild: create new table, copy rows, drop old, rename, recreate indexes and triggers. Preserve every row and every trigger.
4. Foreign keys are always enforced in D1. Order inserts and deletes accordingly.

## Authoring
- One migration file per change, named with its sequence number and a short slug.
- Make it idempotent where SQLite allows (`IF NOT EXISTS` on tables and indexes). Where it does not, say so in the report.
- Backfills: compute from existing data in SQL, never hardcode row values. State the expected affected row count before running.
- No destructive statements (`DROP TABLE`, `DELETE` without WHERE, column drops) without Jon's explicit approval naming the table.

## Applying
1. Apply locally first (`wrangler d1 migrations apply <db> --local` from the app folder). Fix errors locally, never by editing a migration that already ran remotely.
2. Run the app's tests against the local database.
3. Remote apply (`--remote`) requires Jon's explicit approval in the current task. A general "implement this" does not cover remote D1 writes. Stop and ask, showing the exact SQL.
4. Never deploy a Worker that depends on a migration before that migration is applied remotely. Order is always: migration first, deploy second.

## Verify after remote apply
- Query the new schema (`PRAGMA table_info`) and one read that exercises the change.
- Report: migration number, database, rows affected, verification query result.
- Update the app's `docs/04_state.md` schema version in the same task.
