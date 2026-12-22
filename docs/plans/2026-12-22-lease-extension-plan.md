# Record a lease extension (2026-12-22)

**Problem.** A lease that was extended by addendum cannot be recorded. Lease intake refuses it (the new term must
start after the old lease ends and creates a second lease), and no screen changes an end date. Billing skips a
lease past its end date, so an extended tenant silently stops being billed.

## What already exists (read from the code)

| Need | Owner | Status |
|---|---|---|
| Rent by period, proration, fail-closed checks | `server/lib/rent-schedule.ts` | reused unchanged |
| CAM and other recurring lines by period | `lease_recurring_charges`, same engine | reused unchanged |
| Months due but not billed | `server/lib/billing-gaps.ts` | reused unchanged |
| Expiration, rent-step and option dates | `critical_dates` view (0041) | reused unchanged |
| Extending a lease | none: `git grep "effective_end\|end_date" server/routes` finds no writer except PUT /leases/:id, which refuses it once a schedule exists | **new** |

## Design

- `server/lib/lease-extension.ts` (pure): takes the lease, its schedule rows and the new terms; returns the exact
  rows to retire and add, or a plain reason to refuse. It runs the billing engine over every affected month, so an
  extension that could not bill is refused before anything is written.
- `extend_lease(jsonb)` (migration 0042): applies that plan in one transaction, under the same unit lock as
  `approve_lease_abstract`. It refuses if the lease or its rows changed since the plan was made.
- `POST /api/leases/:id/extension/preview` and `POST /api/leases/:id/extension`: same planner, so what is reviewed
  is what is saved.
- "Extend lease" on the lease page: new end date, rent steps, CAM, optional option-notice date, then review, then save.

## Rules

1. Rent before the first new step is unchanged. A lease with no schedule gets one row for its old rent.
2. The first new rent starts after the lease start and no later than the day after the old end date (no gap).
3. Retired rows are superseded, never edited or deleted.
4. Recurring charges that ran to the old end date run to the new one. Charges that ended earlier stay ended. An
   `other` charge keeps its `charge_code`, so a billed month keeps its key and cannot bill twice.
5. Nothing is posted. Months already past show on the Bill list as not billed.
6. Another active or pending lease on the suite that overlaps the new term blocks the extension.

## Pre-mortem

| Failure | What catches it |
|---|---|
| CAM stops at the old end date while rent continues | rule 4; engine check and a test on the first new month |
| A month bills twice after the rows are replaced | billing keys are lease + month + type or `charge_code`; tested |
| Saved with figures nobody reviewed | the save must carry the preview's `review_id`, a hash of the rows, terms and plan |
| Posted by hand and then by the billing run | in the run's window (days 1-3) the current month is shown apart, as may still bill |
| Saved twice, or saved over someone else's change | `expected_end_date` and row ids compared under the lock; second save returns 409 |

Load: one person, about 140 leases, one lease per call. Nothing bottlenecks at this scale.

Deploy: merge, apply 0042 (DB Migrate only runs from `main`), then rerun CI on `main`, which refuses to deploy while
0042 is unapplied. 0042 only adds a function.
