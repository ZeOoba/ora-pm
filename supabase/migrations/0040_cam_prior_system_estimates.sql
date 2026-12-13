-- 0040: CAM estimates billed outside the app (audit 2026-12-10, cam-estimated-paid-ignores-prior-system-billing)
--
-- The true-up is what the tenant owes for the year minus the CAM estimates billed to it. The app can only
-- see estimates it billed itself. Billing moved here from QuickBooks part-way through, and the
-- balance forward (0030) carries one figure per lease with no split by charge type, so every estimate
-- billed in QuickBooks was invisible and the true-up would have billed the tenant for it a second time.
--
-- cam_reconciliations gains:
--   estimate_months_unbilled          months (1-12) the lease was in effect in the year that the app's live
--                                     cam_estimate charges do not cover in full, as last calculated.
--   estimates_billed_in_app           what those charges total for the year.
--   prior_estimates_needed            true = approval is blocked until a person answers. These three are
--                                     NULL on a draft calculated before 0040: recalculate it.
--   prior_system_estimates            CAM estimates billed to the tenant OUTSIDE the app for those months,
--                                     total dollars, entered by a person. 0 = none were billed. NULL = nobody
--                                     has answered.
--   prior_system_estimate_months      the months the answer covers, and
--   prior_system_app_billed           the app's own total when it was given. If either stops matching, the
--                                     answer is stale: it is not counted and the draft cannot be approved.
--   prior_system_estimates_by/_at/_note   who answered, when, and from what record.
--
-- server/routes/cam.ts refuses to approve a draft while that is unanswered. The check runs in the route just
-- before approve_cam_reconciliation() (0024), which is unchanged and does not repeat it: an estimate posted or
-- voided in the instant between the two is not seen (as before 0040), nor is a recorded $0 answer cleared then.
--
-- Existing rows: every column is NULL. No row is re-priced. A draft must be answered for before approval;
-- billed rows are untouched.
--
-- PRE-FLIGHT (read-only): SELECT status, count(*), count(*) FILTER (WHERE true_up_amount <> 0)
--   FROM cam_reconciliations GROUP BY 1;  -- compare after applying: must be unchanged
-- DEPLOY ORDER: apply BEFORE deploying the route. It selects these columns on every calculate and
-- approve and fails closed (500, nothing saved or posted) without them. Until the route is deployed the old
-- one still approves with no check, so approve no CAM true-up until both are live.
-- RE-RUNNABLE: ADD COLUMN IF NOT EXISTS; constraints dropped and re-added.
-- Rollback: roll the route back first, then DROP the nine columns (the constraints go with them). That
-- discards every recorded answer.

ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS estimate_months_unbilled INTEGER[];
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS estimates_billed_in_app NUMERIC(12,2);
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_estimates_needed BOOLEAN;
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates NUMERIC(12,2);
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimate_months INTEGER[];
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_app_billed NUMERIC(12,2);
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates_by TEXT;
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates_at TIMESTAMPTZ;
ALTER TABLE cam_reconciliations ADD COLUMN IF NOT EXISTS prior_system_estimates_note TEXT;

ALTER TABLE cam_reconciliations DROP CONSTRAINT IF EXISTS cam_reconciliations_prior_estimates_check;
ALTER TABLE cam_reconciliations ADD CONSTRAINT cam_reconciliations_prior_estimates_check
  CHECK (prior_system_estimates IS NULL OR prior_system_estimates >= 0);

-- An answer is complete (amount, months, app total, who, when, source) or absent.
ALTER TABLE cam_reconciliations DROP CONSTRAINT IF EXISTS cam_reconciliations_prior_estimates_complete_check;
ALTER TABLE cam_reconciliations ADD CONSTRAINT cam_reconciliations_prior_estimates_complete_check CHECK (
  (prior_system_estimates IS NULL AND prior_system_estimate_months IS NULL AND prior_system_app_billed IS NULL AND prior_system_estimates_by IS NULL
    AND prior_system_estimates_at IS NULL AND prior_system_estimates_note IS NULL)
  OR (prior_system_estimates IS NOT NULL AND prior_system_estimate_months IS NOT NULL AND prior_system_app_billed IS NOT NULL AND prior_system_estimates_by IS NOT NULL
    AND prior_system_estimates_at IS NOT NULL AND prior_system_estimates_note IS NOT NULL)
);

COMMENT ON COLUMN cam_reconciliations.prior_system_estimates IS 'CAM estimates billed outside the app (QuickBooks) for prior_system_estimate_months, total $. 0 = none billed. NULL = not answered.';
COMMENT ON COLUMN cam_reconciliations.estimate_months_unbilled IS 'Months (1-12) in effect the app''s live cam_estimate charges do not cover in full, as last calculated. NULL = calculated before 0040.';
