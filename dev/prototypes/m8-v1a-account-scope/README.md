# Prototype: the AWS account enforced by the database (M8 V1-A)

Run before any application code. Evidence only: nothing in the product or CI runs these files, and
`candidate.sql` is not a migration. The migration built from it is in `database/migrations-admin/`.

**The migration has since changed in three ways:** the thirteen new columns hold a reference, not the account ID; the
backfill reads every workspace table for traces of another account; and three more tables are under the rule. The times
below fill 5 of the 14 stamped tables; the migrations README has the times to plan with.

Six proofs were required: inserts, updates, reads, backfill, tenant isolation and rollback. All six pass on
PostgreSQL 16.16 and 14. Scale 1 is about production's row counts per workspace; scale 100 is 100 times that.

## PostgreSQL 16, scale 1

```
PASS lock cap - three tables blocked 3/6/9 s: gave up after 5004 ms, nothing applied
PASS apply - 85 resources in total; transaction 142 ms + commit 2 ms = exclusive lock time
PASS re-run - idempotent, 62 ms
PASS 4 backfill - single-account workspace attributed; switched and never-connected workspaces unattributed; updated_at unchanged
PASS single account - same row counts as before for connected, switched and never-connected workspaces, no account chosen
PASS 6 rollback - 19 ms; every row and the whole catalog identical to before the migration, older job accounts kept; migration applies again
PASS 1 inserts - default stamps the chosen account; same ARN in both accounts; another account or NULL refused (42501); no choice refused (DC409)
PASS 3 reads - each account sees and counts only its rows; no choice with two accounts is an error, never a mix
PASS 2 updates - whole-workspace UPDATE and DELETE touch one account only; a row cannot be moved to another account; upsert updates its own row
PASS 5 tenant isolation - row security enabled, then forced: another workspace's account shows none of its rows; no cross-workspace write; the app role cannot remove the rule
PASS speed - resources 0.23 ms with, 0.07 ms without; findings 0.16 with, 0.08 without
11 checks passed
```

## PostgreSQL 16, scale 100

```
PASS lock cap - three tables blocked 3/6/9 s: gave up after 5005 ms, nothing applied
PASS apply - 8500 resources in total; transaction 4374 ms + commit 41 ms = exclusive lock time
PASS re-run - idempotent, 288 ms
PASS 4 backfill - single-account workspace attributed; switched and never-connected workspaces unattributed; updated_at unchanged
PASS single account - same row counts as before for connected, switched and never-connected workspaces, no account chosen
PASS 6 rollback - 13 ms; every row and the whole catalog identical to before the migration, older job accounts kept; migration applies again
PASS 1 inserts - default stamps the chosen account; same ARN in both accounts; another account or NULL refused (42501); no choice refused (DC409)
PASS 3 reads - each account sees and counts only its rows; no choice with two accounts is an error, never a mix
PASS 2 updates - whole-workspace UPDATE and DELETE touch one account only; a row cannot be moved to another account; upsert updates its own row
PASS 5 tenant isolation - row security enabled, then forced: another workspace's account shows none of its rows; no cross-workspace write; the app role cannot remove the rule
PASS speed - resources 2.16 ms with, 2.06 ms without; findings 3.88 with, 3.50 without
11 checks passed
```

## PostgreSQL 14, scale 1

```
PASS lock cap - three tables blocked 3/6/9 s: gave up after 5004 ms, nothing applied
PASS apply - 85 resources in total; transaction 101 ms + commit 17 ms = exclusive lock time
PASS re-run - idempotent, 53 ms
PASS 4 backfill - single-account workspace attributed; switched and never-connected workspaces unattributed; updated_at unchanged
PASS single account - same row counts as before for connected, switched and never-connected workspaces, no account chosen
PASS 6 rollback - 17 ms; every row and the whole catalog identical to before the migration, older job accounts kept; migration applies again
PASS 1 inserts - default stamps the chosen account; same ARN in both accounts; another account or NULL refused (42501); no choice refused (DC409)
PASS 3 reads - each account sees and counts only its rows; no choice with two accounts is an error, never a mix
PASS 2 updates - whole-workspace UPDATE and DELETE touch one account only; a row cannot be moved to another account; upsert updates its own row
PASS 5 tenant isolation - row security enabled, then forced: another workspace's account shows none of its rows; no cross-workspace write; the app role cannot remove the rule
PASS speed - resources 0.18 ms with, 0.05 ms without; findings 0.13 with, 0.06 without
11 checks passed
```

## PostgreSQL 14, scale 100

```
PASS lock cap - three tables blocked 3/6/9 s: gave up after 5002 ms, nothing applied
PASS apply - 8500 resources in total; transaction 4614 ms + commit 4 ms = exclusive lock time
PASS re-run - idempotent, 359 ms
PASS 4 backfill - single-account workspace attributed; switched and never-connected workspaces unattributed; updated_at unchanged
PASS single account - same row counts as before for connected, switched and never-connected workspaces, no account chosen
PASS 6 rollback - 18 ms; every row and the whole catalog identical to before the migration, older job accounts kept; migration applies again
PASS 1 inserts - default stamps the chosen account; same ARN in both accounts; another account or NULL refused (42501); no choice refused (DC409)
PASS 3 reads - each account sees and counts only its rows; no choice with two accounts is an error, never a mix
PASS 2 updates - whole-workspace UPDATE and DELETE touch one account only; a row cannot be moved to another account; upsert updates its own row
PASS 5 tenant isolation - row security enabled, then forced: another workspace's account shows none of its rows; no cross-workspace write; the app role cannot remove the rule
PASS speed - resources 2.54 ms with, 2.23 ms without; findings 3.97 with, 3.58 without
11 checks passed
```
