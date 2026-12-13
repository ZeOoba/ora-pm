-- 0040: CAM estimates billed outside the app (audit 2026-12-10, cam-estimated-paid-ignores-prior-system-billing)
--
-- The true-up is what the tenant owes for the year minus the CAM estimates billed to it. The app can only
-- see estimates it billed itself. Billing moved here from QuickBooks part-way through, and the
-- balance forward (0030) carries one figure per lease with no split by charge type, so every estimate
-- billed in QuickBooks was invisible and the true-up would have billed the tenant for it a second time.
--
-- cam_reconciliations gains:
--   estimate_months_unbilled          months (1-12) the lease was in effect in the year with no live
--                                     cam_estimate charge in the app, as last calculated. NULL = calculated
--                                     before 0040.
--   prior_system_estimates            CAM estimates billed to the tenant OUTSIDE the app for those months,
--                                     total dollars, entered by a person. 0 = none were billed. NULL = nobody
--                                     has answered.
--   prior_system_estimate_months      the months that answer covers. If they stop matching the months the app
--                                     has no estimate for, the answer is stale and the draft cannot be approved.
--   prior_system_estimates_by/_at/_note   who answered, when, and from what record.
--
-- server/routes/cam.ts refuses to approve a non-zero true-up while months are unbilled and unanswered.
--
-- Existing rows: every column is NULL. No row is re-priced. A draft must be answered for before approval;
-- billed rows are untouched.
--
-- PRE-FLIGHT (read-only): SELECT status, count(*), count(*) FILTER (WHERE true_up_amount <> 0)
--   FROM cam_reconciliations GROUP BY 1;  -- compare after applying: must be unchanged
-- DEPLOY ORDER: apply BEFORE deploying the route. It selects these columns on every calculate and
-- approve and fails closed (500, nothing saved or posted) without them.
-- RE-RUNNABLE: ADD COLUMN IF NOT EXISTS; constraints dropped and re-added.
-- Rollback: roll the route back first, then DROP the six columns (the constraints go with them). That
-- discards every recorded answer.

ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS estimate_months_unbilled INTEGER[];
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates NUMERIC(12,2);
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimate_months INTEGER[];
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates_by TEXT;
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates_at TIMESTAMPTZ;
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates_note TEXT;

ALTER TABLE cam_reconciliations DROP CONSTRAINT IF EXISTS cam_reconciliations_prior_estimates_check;
ALTER TABLE cam_reconciliations ADD CONSTRAINT cam_reconciliations_prior_estimates_check
  CHECK (prior_system_estimates IS NULL OR prior_system_estimates >= 0);

-- An answer is complete (amount, months, who, when, source) or absent.
ALTER TABLE cam_reconciliations DROP CONSTRAINT IF EXISTS cam_reconciliations_prior_estimates_complete_check;
ALTER TABLE cam_reconciliations ADD CONSTRAINT cam_reconciliations_prior_estimates_complete_check CHECK (
  (prior_system_estimates IS NULL AND prior_system_estimate_months IS NULL AND prior_system_estimates_by IS NULL
    AND prior_system_estimates_at IS NULL AND prior_system_estimates_note IS NULL)
  OR (prior_system_estimates IS NOT NULL AND prior_system_estimate_months IS NOT NULL AND prior_system_estimates_by IS NOT NULL
    AND prior_system_estimates_at IS NOT NULL AND prior_system_estimates_note IS NOT NULL)
);

COMMENT ON COLUMN cam_reconciliations.prior_system_estimates IS 'CAM estimates billed outside the app (QuickBooks) for prior_system_estimate_months, total $. 0 = none billed. NULL = not answered.';
COMMENT ON COLUMN cam_reconciliations.estimate_months_unbilled IS 'Months (1-12) in effect with no live cam_estimate charge in the app, as last calculated. NULL = calculated before 0040.';
