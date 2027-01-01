// server/lib/schemas.ts
import { z } from 'zod'
import { isoDate as bankDate, positiveDollars, reason, uuid } from './deposits'
import { EXPENSE_CATEGORIES } from './cam'

// Shared validators
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD')
const positiveAmount = z.number().positive('Amount must be positive')
const nonNegativeAmount = z.number().min(0, 'Amount cannot be negative')

/**
 * $50,000 -- hard ceiling on any single ACH debit (OI-040): the portal payment intent
 * (routes/stripe.ts) and, since audit 2026-11-23, the off-session autopay debit (routes/cron.ts).
 * It bounds the blast radius of one debit regardless of what a lease happens to owe.
 */
export const MAX_PAYMENT_CENTS = 5_000_000
export const MAX_MONTHLY_DOLLARS = MAX_PAYMENT_CENTS / 100
export const isWholeCents = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6
const OVER_MONTHLY_CAP = `Cannot exceed $${MAX_MONTHLY_DOLLARS.toLocaleString('en-US')} per month`
const NOT_WHOLE_CENTS = 'Must be in whole cents'
// Monthly lease amounts are billed and autopay-debited in the same run, so a value mistyped with
// extra digits or sub-cent precision is refused at entry (audit 2026-11-23, autopay-no-absolute-ceiling).
const monthlyLeaseAmount = (base: z.ZodNumber) =>
  base.max(MAX_MONTHLY_DOLLARS, OVER_MONTHLY_CAP).refine(isWholeCents, NOT_WHOLE_CENTS)
/**
 * The same two limits for a write path that does not go through a Zod schema (the lease-abstract approval,
 * server/lib/lease-approve.ts): the reason a finite monthly amount is refused, or null if it is allowed.
 */
export function monthlyAmountLimitProblem(n: number): string | null {
  if (n > MAX_MONTHLY_DOLLARS) return OVER_MONTHLY_CAP
  if (!isWholeCents(n)) return NOT_WHOLE_CENTS
  return null
}
/** A YYYY-MM-DD string that is a real calendar date (no Feb 30). */
const isRealDate = (s: string) => {
  const [y, m, d] = s.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

// Property — PropertyForm.tsx handleSubmit is the sole API write path (POST
// create, PUT edit; scripts/import-from-pipeline.mjs writes the DB directly).
// Keys match that payload exactly; the form sends null for blank optional
// fields. zip is nullable since 0005_relax_property_zip_and_unit_sf.sql.
export const PropertyInsertSchema = z.object({
  name: z.string().min(1),
  address: z.string().min(1),
  city: z.string().min(1),
  state: z.string().length(2),
  zip: z.string().regex(/^\d{5}(-\d{4})?$/, 'Invalid zip').nullish(),
  total_sf: z.number().positive().nullish(),
  // 0021 / CAM building-RSF ruling 2026-11-08: the building or project rentable SF the lease form
  // names — the CAM Proportionate Share denominator. Entered by a human from the lease; never
  // derived from summed unit SF (that is what total_sf holds after an import).
  cam_denominator_rsf: z.number().positive().nullish(),
  property_type: z.enum(['commercial', 'industrial', 'retail', 'multifamily', 'office', 'other']),
  entity_llc: z.string().nullish(),
  notes: z.string().nullish(),
}).strict()
export const PropertyUpdateSchema = PropertyInsertSchema.partial()

// Tenant — TenantForm.tsx handleSubmit is the sole API write path (POST/PUT).
// auth_user_id and stripe_customer_id are server-owned (portal-auth.ts,
// stripe.ts) and deliberately excluded; `.strict()` turns them into a 422.
const partyText = z.string().trim().min(1, 'Leave it out rather than blank').max(2000).nullish()
export const TenantInsertSchema = z.object({
  name: z.string().min(1),
  contact_name: z.string().nullish(),
  contact_email: z.string().email().nullish(),
  contact_phone: z.string().nullish(),
  // 0020: the parties and addresses a notice, estoppel or amendment needs. Lease intake fills them only when blank.
  legal_name: partyText,
  dba: partyText,
  notice_address: partyText,
  billing_address: partyText,
  guarantor_name: partyText,
  notes: z.string().nullish(),
}).strict()
export const TenantUpdateSchema = TenantInsertSchema.partial()

// 0026 cross-field rules the DB CHECKs also enforce, checked here so a bad payload is a 422 with a
// field message rather than a CHECK violation. Applied only to keys present in the payload (a PUT
// is partial; the DB still guards a combination split across two requests).
function camTermsCrossChecks(v: { cam_reconciled?: boolean; cam_exclusion_reason?: string | null; cam_annual_cap?: number | null; cam_cap_through?: string | null }, ctx: z.RefinementCtx) {
  if (v.cam_reconciled === false && !(typeof v.cam_exclusion_reason === 'string' && v.cam_exclusion_reason.trim() !== '')) {
    ctx.addIssue({ code: 'custom', path: ['cam_exclusion_reason'], message: 'Required when the lease is not CAM-reconciled' })
  }
  if (v.cam_cap_through != null && 'cam_annual_cap' in v && v.cam_annual_cap == null) {
    ctx.addIssue({ code: 'custom', path: ['cam_cap_through'], message: 'A cap end date needs the annual cap' })
  }
}

// Lease
const LeaseObjectSchema = z.object({
  tenant_id: z.string().uuid(),
  unit_id: z.string().uuid(),
  status: z.enum(['active', 'expired', 'terminated', 'pending']).default('active'),
  start_date: isoDate,
  end_date: isoDate,
  base_rent_monthly: monthlyLeaseAmount(positiveAmount),
  cam_estimate_monthly: monthlyLeaseAmount(nonNegativeAmount).default(0),
  rent_type: z.enum(['nnn', 'gross', 'modified_gross']).default('nnn'),
  security_deposit: nonNegativeAmount.optional(),
  expense_stop_amount: nonNegativeAmount.nullish(),
  // 0021 / CAM ruling 2026-11-08. proportionate_share_pct is a FRACTION in (0, 1] (12.5% = 0.125),
  // matching the DB CHECK; LeaseForm converts the percent the user types.
  proportionate_share_pct: z.number().gt(0, 'Must be above 0').max(1, 'Must be a fraction of at most 1 (100%)').nullish(),
  base_year: z.number().int().min(1900).max(2200).nullish(),
  // Base-year TOTAL recoverable expenses for the whole building/project pool ($/yr) — not the tenant's share.
  base_year_expense_amount: nonNegativeAmount.nullish(),
  // 0026 / CAM rulings 2026-11-10 — same rules as the DB CHECKs. recoverable_categories: null = every
  // recoverable expense; otherwise a non-empty, duplicate-free subset of expenses.category.
  recoverable_categories: z.array(z.enum(EXPENSE_CATEGORIES)).min(1, 'Pick at least one category')
    .refine((a) => new Set(a).size === a.length, 'A category is listed twice').nullish(),
  base_year_categories: z.array(z.enum(EXPENSE_CATEGORIES)).min(1, 'Pick at least one category')
    .refine((a) => new Set(a).size === a.length, 'A category is listed twice').nullish(),
  // NUMERIC(12,2): whole cents above 0, below the column's range (REFUTE 0026: 0.001 and 1e13 used
  // to pass here and fail at the DB as a 500).
  cam_annual_cap: z.number().positive('Amount must be positive').max(9_999_999_999.99)
    .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'At most 2 decimal places').nullish(),
  cam_cap_through: isoDate.refine(isRealDate, 'Not a real calendar date').nullish(),
  cam_reconciled: z.boolean().optional(),
  cam_exclusion_reason: z.string().nullish(),
  ti_allowance: nonNegativeAmount.nullish(),
  notes: z.string().nullish(),
})
export const LeaseInsertSchema = LeaseObjectSchema.superRefine(camTermsCrossChecks)
export const LeaseUpdateSchema = LeaseObjectSchema.partial().superRefine(camTermsCrossChecks)

// Charge
export const ChargeInsertSchema = z.object({
  lease_id: z.string().uuid(),
  charge_date: isoDate,
  due_date: isoDate,
  period_start: isoDate,
  period_end: isoDate,
  type: z.enum([
    'rent', 'cam_estimate', 'cam_true_up', 'late_fee', 'security_deposit',
    'utility_water', 'utility_gas', 'utility_electric', 'utility_other',
    'percentage_rent', 'other',
  ]),
  amount: nonNegativeAmount,
  description: z.string().optional(),
  source: z.enum(['auto', 'manual']).default('manual'),
  // OI-046 gap closure: migration 0011 made this column NOT NULL with no DB
  // default. Optional here so a client-supplied dedupe key (e.g. an admin
  // UI resending an identical retry) passes through unchanged; charges.ts's
  // POST handler defaults it to `manual:${crypto.randomUUID()}` when absent
  // so every insert still satisfies the NOT NULL constraint.
  idempotency_key: z.string().min(1).optional(),
})

// Voiding charges (0058). late_fee_ids: the fees the preview offered that the person ticked.
export const ChargeVoidPreviewSchema = z.object({
  charge_ids: z.array(z.string().uuid()).min(1).max(200),
  late_fee_ids: z.array(z.string().uuid()).max(200).default([]),
}).strict()
export const ChargeVoidSchema = ChargeVoidPreviewSchema.extend({
  token: z.string().regex(/^[0-9a-f]{32}$/),
  reason: z.string().trim().min(1).max(500),
}).strict()

// Payment — manual (check/wire/other) entry from PaymentsList.tsx only. ACH
// rows are written by the Stripe webhook (stripe.ts) and autopay cron
// (cron.ts) straight to the DB, never through this schema. A client-supplied
// stripe_payment_intent_id would occupy payments_stripe_pi_uniq (0011) and
// make the real webhook insert look like a duplicate, so neither it nor
// method 'ach_stripe' is accepted here.
export const PaymentInsertSchema = z.object({
  lease_id: z.string().uuid(),
  payment_date: isoDate,
  amount: positiveAmount,
  method: z.enum(['check', 'wire', 'other']),
  check_number: z.string().nullish(),
  notes: z.string().nullish(),
  // OI-082: migration 0015 made this column NOT NULL + UNIQUE
  // (payments_idempotency_key_uniq) — the 0011 partial indexes never covered
  // manual rows, so a double-submitted form / retried request inserted twice
  // and ar_ledger summed both. Same shape as ChargeInsertSchema (OI-046):
  // optional so PaymentsList.tsx's one-key-per-form-session token passes
  // through unchanged (a retry resends the same value and collides instead
  // of duplicating); payments.ts's POST handler defaults it to
  // `manual:${crypto.randomUUID()}` when absent. min(1) — an empty string is
  // a useless dedupe token, not a NULL, and would be silently accepted.
  idempotency_key: z.string().min(1).optional(),
}).strict()

// The bank returned a check, wire or other payment (0053).
export const PaymentReturnSchema = z.object({
  returned_on: bankDate,
  reason,
  /** The bank's fee in exact dollars, billed to the tenant in the same step. */
  fee: positiveDollars.optional(),
  /** Only when a cash-basis company already refunded this tenant's deposit. */
  owe_back_account_id: uuid.optional(),
}).strict()
export const OweBackSchema = z.object({ account_id: uuid }).strict()

// Stripe payment-intent client-generated idempotency token — one per pay
// attempt, reused verbatim by the client on retry. Echoed into the Stripe
// idempotencyKey (`pi:<tenantId>:<client_request_id>`) so a client retry
// after a network timeout can't mint a second PaymentIntent (OI-035).
export const PaymentIntentClientRequestIdSchema = z.string().uuid('client_request_id must be a valid UUID')

// Expense — ExpensesList.tsx handleSubmit is the sole write path (create only;
// no admin-UI page issues PUT /expenses/:id yet). Keys match the `expenses`
// columns in 0002_financial_tables.sql exactly; the form sends null for blank
// vendor/invoice_ref/description. `.strict()` per OI-041 — the previous
// non-strict schema named a nonexistent `is_cam_recoverable` column and
// silently stripped the real `recoverable`, so every insert failed PGRST204.
export const ExpenseInsertSchema = z.object({
  property_id: z.string().uuid(),
  expense_date: isoDate,
  amount: positiveAmount,
  category: z.enum(['taxes', 'insurance', 'maintenance', 'utilities', 'management', 'capital', 'other']),
  vendor: z.string().nullish(),
  description: z.string().nullish(),
  recoverable: z.boolean().default(false),
  invoice_ref: z.string().nullish(),
}).strict()
export const ExpenseUpdateSchema = ExpenseInsertSchema.partial()

// CAM reconciliation calculate/save (OI-041 slice)
// total_property_recoverable_expenses / total_leased_sf: optional and IGNORED by /cam/calculate,
// which recomputes both from the DB (audit finding cam-denominator-client-snapshot). Still
// shape-validated when present so an older page bundle that sends them gets the same 422 on junk.
export const CamCalculateSchema = z.object({
  lease_id: z.string().uuid(),
  reconciliation_year: z.number().int().positive(),
  total_property_recoverable_expenses: positiveAmount.optional(),
  total_leased_sf: positiveAmount.optional(),
})

// POST /cam/changed-since-billed/settle (0052). current_total: the total the person saw, as an exact string.
export const CamSettleSchema = z.object({
  reconciliation_ids: z.array(z.string().uuid()).min(1).max(500),
  current_total: z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/, 'Must be an amount like 1250.00'),
  reason: z.string().trim().min(1, 'Say how this was settled').max(500),
  link: z.object({ kind: z.enum(['payment', 'charge']), id: z.string().uuid() }).strict().nullish(),
}).strict()

// POST /cam/:id/approve. reviewed_other_charge_ids: the 'other' and utility charges the page listed and
// the person confirmed are not for this year's recoverable expenses. Must be exactly what the server finds now.
export const CamApproveSchema = z.object({
  reviewed_other_charge_ids: z.array(z.string().uuid()).max(10_000).optional(),
})

// PUT /cam/:id/prior-estimates (0040): CAM estimates billed outside the app for `months`. months and
// billed_in_app are what the page showed when the amount was entered. amount null clears the answer; otherwise the source is required.
export const CamPriorEstimatesSchema = z.object({
  amount: z.number().min(0).max(10_000_000)
    .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Use dollars and cents')
    .nullable(),
  months: z.array(z.number().int().min(1).max(12)).max(12),
  billed_in_app: z.number().min(0),
  note: z.string().trim().max(500).optional(),
}).strict().superRefine((v, ctx) => {
  if (v.amount !== null && !v.note) ctx.addIssue({ code: 'custom', path: ['note'], message: 'Say where the amount comes from' })
})

// GET /cam/recoverable-expenses query — uuid-checked so a malformed id is a 400, not a Postgres
// 22P02 500; year bounds match the CAM page's year input (min 2000).
export const CamRecoverableQuerySchema = z.object({
  property_id: z.string().uuid(),
  year: z.coerce.number().int().min(2000).max(2100),
})

// ---------------------------------------------------------------------------
// Remaining CRUD mass-assignment schemas (OI-041 remainder — Task 9).
// All `.strict()` — an unexpected field (including `id`/`created_at`) surfaces
// as a visible 422 rather than being silently dropped. Field lists below were
// verified against the actual admin-UI call sites (see task-9-report.md for
// which pages were checked), not guessed from the DB schema.
// ---------------------------------------------------------------------------

// Budget upsert — unique on (property_id, year, category). BudgetsList.tsx
// saves one category at a time via Promise.all (never a real batch array),
// but budgets.ts's route accepts whatever Supabase .upsert() is handed,
// which passes an array straight through with no row-count bound. The route
// wraps this schema in z.union([BudgetUpsertSchema, z.array(...).max(50)]) —
// 50 is comfortably above the 10-category ceiling ALL_CATEGORIES can ever
// produce in one save, so it's a defensive cap, not a UI-observed batch size.
export const BudgetUpsertSchema = z.object({
  property_id: z.string().uuid(),
  year: z.number().int().min(2000).max(2100),
  category: z.enum([
    'rental_income', 'cam_income', 'other_income',
    'taxes', 'insurance', 'maintenance', 'utilities', 'management', 'capital', 'other',
  ]),
  budgeted_amount: nonNegativeAmount,
}).strict()

// Insurance certificate — InsuranceForm.tsx is the sole write path (create
// only; no admin-UI page currently issues PUT /insurance/:id). `status` is a
// real DB column but is never client-set — insurance.ts's GET always
// overwrites it with a computed value from expiration_date, so it's
// deliberately excluded here rather than trusting a client-supplied value.
//
// Bounds (OI-083 follow-up, post-merge REFUTE of #127): real calendar dates, and
// expiration strictly after effective (the insurance_dates_valid CHECK in 0003),
// so bad input is a 400 here instead of a 500 from Postgres; length caps on the
// free-text fields; coverage in whole cents up to $1,000,000,000.
// Coverage uses an exact round-trip check, not isWholeCents: that helper's
// absolute 1e-6 tolerance on n*100 rejects about 8% of valid two-decimal
// amounts above ~$160M (fine for the $50k monthly lease amounts it guards).
const realDate = isoDate.refine(isRealDate, 'Not a real calendar date')
const isTwoDecimals = (n: number) => Number(n.toFixed(2)) === n
const InsuranceFields = z.object({
  tenant_id: z.string().uuid(),
  policy_type: z.enum(['general_liability', 'property', 'workers_comp', 'umbrella', 'other']),
  carrier: z.string().max(200).nullish(),
  policy_number: z.string().max(100).nullish(),
  coverage_amount: positiveAmount.max(1_000_000_000).refine(isTwoDecimals, NOT_WHOLE_CENTS).nullish(),
  effective_date: realDate,
  expiration_date: realDate,
}).strict()
// Plain YYYY-MM-DD strings, so string order is date order.
const expirationAfterEffective = (v: { effective_date: string; expiration_date: string }, ctx: z.RefinementCtx) => {
  if (v.expiration_date <= v.effective_date) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['expiration_date'], message: 'Must be after effective_date' })
  }
}
export const InsuranceInsertSchema = InsuranceFields.superRefine(expirationAfterEffective)
// A partial update can't check date order without the stored row; the DB CHECK still holds.
export const InsuranceUpdateSchema = InsuranceFields.partial()

// Tenant-portal COI submit (POST /api/portal/insurance, OI-083). Same field
// rules as the admin insert, minus tenant_id (always resolved server-side from
// the authenticated user, never client-supplied), plus the storage key of the
// file the portal just uploaded. storage_path's ownership check (must sit in
// the caller's own insurance-certs/<tenants.id>/ folder) needs the resolved
// tenant id, so it lives in portal-insurance.ts, not here.
export const PortalInsuranceInsertSchema = InsuranceFields.omit({ tenant_id: true }).extend({
  storage_path: z.string().nullish(),
}).strict().superRefine(expirationAfterEffective)

// Unit — PropertyDetail.tsx's "Add Unit" form is the sole write path (create
// only; no admin-UI page currently issues PUT /units/:id).
export const UnitInsertSchema = z.object({
  property_id: z.string().uuid(),
  suite: z.string().min(1),
  floor: z.string().nullish(),
  sf: z.number().positive(),
  status: z.enum(['occupied', 'vacant', 'notice', 'unavailable']).default('vacant'),
}).strict()
export const UnitUpdateSchema = UnitInsertSchema.partial()

// Renewal update — no admin-UI page currently issues PUT /renewals/:id
// (RenewalsPipeline.tsx is read-only), so field list follows the plan's
// explicit scope rather than an observed call site: status enum + dates +
// notes only. Deliberately excludes `proposed_terms` (unused by any UI),
// and `id`/`created_at`/`lease_id`/`updated_at` (updated_at stays
// server-stamped in the route, same as before this change).
export const RenewalUpdateSchema = z.object({
  status: z.enum(['tracking', 'proposal_sent', 'negotiating', 'executed', 'declined']).optional(),
  expiration_date: isoDate.optional(),
  target_decision_date: isoDate.nullish(),
  notes: z.string().nullish(),
}).strict()

// Lease amendment insert (POST /leases/:id/amendments) — lease_id comes from
// the URL param, never the body. LeaseDetail.tsx's "Add Amendment" form.
export const LeaseAmendmentInsertSchema = z.object({
  effective_date: isoDate,
  description: z.string().min(1),
  document_path: z.string().nullish(),
  changes: z.record(z.string(), z.unknown()).default({}),
}).strict()

// Lease extension (POST /leases/:id/extension and /extension/preview). Date order, overlaps and coverage are
// checked against the stored lease by server/lib/lease-extension.ts.
export const LeaseExtensionSchema = z.object({
  expected_end_date: isoDate,
  new_end_date: isoDate,
  rent_steps: z.array(z.object({
    effective_start: isoDate,
    base_rent_monthly: monthlyLeaseAmount(positiveAmount),
  }).strict()).min(1, 'Enter the rent for the extension').max(60),
  cam_estimate_monthly: monthlyLeaseAmount(nonNegativeAmount).nullish(),
  cam_start: isoDate.nullish(),
  option_notice_date: isoDate.nullish(),
  option_notice_description: z.string().max(300).nullish(),
  /** The review_id the preview returned; required to save. */
  review_id: z.string().regex(/^[0-9a-f]{64}$/).nullish(),
}).strict()

// Change of rent, CAM, free rent or an earlier end (POST /leases/:id/terms and /terms/preview). Dates are checked against the
// stored lease by server/lib/lease-change.ts.
export const LeaseChangeSchema = z.object({
  version: z.number().int().positive(),
  kind: z.enum(['amendment', 'correction']),
  rent_steps: z.array(z.object({
    effective_start: isoDate,
    base_rent_monthly: monthlyLeaseAmount(positiveAmount),
  }).strict()).max(60).nullish(),
  cam: z.object({ effective_start: isoDate, amount_monthly: monthlyLeaseAmount(nonNegativeAmount) }).strict().nullish(),
  free_rent: z.object({
    add: z.array(z.object({ period_start: isoDate, period_end: isoDate }).strict()).max(60),
    remove: z.array(z.string().uuid()).max(60),
  }).strict().nullish(),
  /** The active concessions the form showed; required with free_rent. */
  concession_ids: z.array(z.string().uuid()).max(200).nullish(),
  /** The active rent rows the form showed. */
  rent_ids: z.array(z.string().uuid()).max(600).nullish(),
  new_end_date: isoDate.nullish(),
  /** The review_id the preview returned; required to save. */
  review_id: z.string().regex(/^[0-9a-f]{64}$/).nullish(),
}).strict()

// Lease notice insert (POST /leases/:id/notices) — lease_id comes from the
// URL param. LeaseDetail.tsx's NoticesSection form.
export const LeaseNoticeInsertSchema = z.object({
  notice_type: z.enum([
    'late_payment', 'lease_violation', 'eviction', 'renewal_offer',
    'move_out_confirmation', 'cam_reconciliation', 'other',
  ]),
  sent_date: isoDate,
  method: z.enum(['email', 'certified_mail', 'portal', 'hand_delivered']),
  document_path: z.string().nullish(),
  notes: z.string().nullish(),
}).strict()

// Tenant correspondence insert (POST /tenants/:id/correspondence) — tenant_id
// comes from the URL param. TenantDetail.tsx's CorrespondenceSection form.
export const TenantCorrespondenceInsertSchema = z.object({
  direction: z.enum(['inbound', 'outbound']),
  contact_date: isoDate,
  subject: z.string().min(1),
  summary: z.string().min(1),
  method: z.enum(['email', 'phone', 'letter', 'portal', 'in_person']),
}).strict()

// Pagination (shared by all list endpoints — added here for co-location)
export const PaginationSchema = z.object({
  limit:  z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
})

// List query (paged list endpoints): pagination + sort/dir/search. `sort` is
// validated against a per-route allow-list in server/lib/list-query.ts.
export const ListQuerySchema = PaginationSchema.extend({
  sort: z.string().optional(),
  dir: z.enum(['asc', 'desc']).default('asc'),
  q: z
    .string()
    .trim()
    .max(100)
    .refine((v) => ![...v].some((ch) => { const n = ch.charCodeAt(0); return n < 0x20 || n === 0x7f }), {
      message: 'q must not contain control characters',
    })
    .optional(),
})
