-- 0047: security deposits (deposit_events) and owner funds (owner_transfers).
--
-- Everything here RECORDS what a person did at the bank. Nothing moves money. Every journal effect goes
-- through 0044 (gl_post_document / gl_void_document), in the transaction that writes the record.
--
-- ══ SECURITY DEPOSITS: how this ledger and tenant billing (0028/0029/0032) coexist ═════════════
-- A deposit can enter the books by two doors, and each dollar uses exactly one:
--   (1) BILLED in the app: charges.type = 'security_deposit' collected as a payment. The tenant-activity
--       run (gl_post_ar_batch / gl_post_ar_cash_batch) posts it to the security_deposit account.
--   (2) RECORDED here: deposit_events, for deposits that were never billed in the app (carried in from
--       the old books, taken directly) and for everything that happens to a deposit afterwards.
-- The per-lease register (deposit_movements) is the UNION of both, and door (1) is only READ, from the
-- tenant-activity journal lines on the deposits account. It is never copied into deposit_events, so a
-- billed deposit cannot be counted twice. One account serves both doors: deposits_held (0044) and the
-- tenant-side security_deposit role (0028) must be the same account (S1).
--   Accrual LLC. Billing posts Dr AR / Cr deposits, so the account (and the register) holds the deposit
--     when it is BILLED. The part not yet paid is 'billed, not collected' (deposit_unpaid: payments pay
--     the oldest due date first, a deposit first within a day, the rule 0029 uses). Only collected money
--     can be refunded, applied or transferred (S5). A deposit billed before the ledger start never posts
--     here: it is inside the opening balance, so it belongs on the opening list.
--   Cash LLC. Nothing posts when billed. The deposit enters the account when 0029's allocation gives it
--     cash. A deposit billed AND paid before the start date is already attributed to its lease by the AR
--     tie-out (allocation seq 0); the register reads it from there, and it must NOT be on the opening list.
--     So the tie-out equation of 0032 becomes: paid pre-start deposits in the app + opening list =
--     the deposits account's opening balance (gl_check_ar_tieout below; the rest of it is unchanged).
--   Applying a deposit to what the tenant owes must lower the tenant's balance in the app as well as the
--     books. It writes ONE payments row (method 'other', key 'deposit-apply:<event id>') and posts
--     Dr deposits / Cr Undeposited Funds. The next tenant-activity run posts that payment as any other,
--     Dr Undeposited Funds / Cr AR (accrual) or Cr the income it pays (cash). Undeposited Funds nets to
--     zero, AR still ties to the app, and a cash LLC books income exactly when the deposit is applied.
--   Taking a deposit directly while the same deposit is billed would count it twice, so 'received' is
--     refused while any billed deposit is unpaid (record the check as a payment instead), and needs a
--     written reason when the lease also has a paid billed deposit. A deposit billed AFTER it was
--     recorded here is refused when it posts, until someone confirms the two are separate (S6).
--
-- Rules (enforced in the database, direct service_role SQL included):
--   S1  deposits_held = the tenant-side security_deposit account when both are chosen; neither can be
--       moved apart, and the choice is fixed once the company has deposit records.
--   S2  Once deposits_held is chosen, only tenant activity, deposit records and opening balances (and
--       reversals) may post to it. A hand-made entry there would have no lease.
--   S3  A lease's deposit never goes below zero on ANY date, whichever door the change comes through.
--       A tenant-activity run that would do it (a bounced deposit already refunded) fails with the lease
--       named; void the refund first.
--   S4  The opening list posts nothing (it is inside the opening balance). It is entered whole: accrual
--       and tied-out cash LLCs must match the account's opening balance to the cent; a cash LLC not yet
--       tied out may not exceed it, and the tie-out then checks it exactly. While a list is live, the
--       opening balance cannot be reversed.
--   S5  Refunds, applications and transfers are limited to collected money, on their date and every later one;
--       a void cannot break that either. While a voided deposit charge (or, on a cash LLC, a returned payment)
--       of the lease is not in the ledger yet, nothing is available: post tenant activity first.
--   S6  No double count between the two doors (above).
--   S7  A record is immutable. It is corrected by a void, which reverses its entry in the same
--       transaction. An application to rent can be voided until its payment is in the ledger, dated in the
--       same month: the void deletes the payment, so a month with the application but not its void would
--       show deposits and undeposited funds too low for good.
--   S8  A lease with deposit records cannot move to another LLC (gl_lease_ar_held).
-- Income: only 'applied' records can reach an income account, never receipt, refund or transfer.
-- Interest owed to the tenant: Dr an expense account / Cr deposits, on the day it is credited to the
-- tenant, for both bases (credited interest is the tenant's money from that day).
-- A transfer between leases of two LLCs is refused: record 'to a new owner' on one, 'received' on the other.
--
-- ══ OWNER FUNDS ════════════════════════════════════════════════════════════════════════════════
--   W1  A transfer between two LLCs posts BOTH companies' entries in one transaction, or neither:
--         loan       payer Dr due from / Cr bank     receiver Dr bank / Cr due to
--         repayment  payer Dr due to / Cr bank       receiver Dr bank / Cr due from
--         equity     payer Dr distributions / Cr bank   receiver Dr bank / Cr contributions (per member)
--   W2  Distributions and contributions post one line per member to equity roles only (0044 D6 checks the
--       account type). An expense account can never be reached.
--   W3  Amounts split by the percentages in effect on the date, to the cent, by largest remainder (then
--       larger share, then id). A different split needs a written reason. Both sides of an equity
--       transfer use one member split; if the two companies' percentages differ, a reason is required.
--   W4  Percentages total exactly 100% per effective date (units of 0.000001%). A change that would alter
--       the percentages behind a recorded split is refused.
--   W5  A repayment cannot exceed what is owed between the pair, on any date, in either company's books.
--   W6  Opening due from / due to balances are listed per affiliate and must equal the opening balance.
--       owner_affiliate_positions reads each company's own journal, so a pair nets to zero only if the
--       two sets of books agree.
--
-- close_check_deposits / close_check_affiliates: the month-end close contract. Every table here that they read
-- has its own key to gl_entities, and every update that can change their answer locks that company row, so
-- nothing moves while someone signs a month (the close itself holds charges and payments). Lists behind an
-- opening balance stay once a month is locked.
-- ORDERING: requires 0023, 0027-0030, 0032, 0044. Independent of 0045 and 0046. Re-runnable.

-- ── Table ──────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS deposit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  lease_id UUID NOT NULL REFERENCES leases(id),
  kind TEXT NOT NULL CONSTRAINT deposit_events_kind_check CHECK (kind IN (
    'opening', 'received', 'interest', 'refunded', 'applied_rent', 'applied_damages', 'transferred_lease', 'transferred_owner')),
  event_date DATE NOT NULL,
  cents BIGINT NOT NULL CONSTRAINT deposit_events_cents_check CHECK (cents > 0 AND cents <= 100000000000000),
  account_id UUID,
  to_lease_id UUID REFERENCES leases(id),
  payment_id UUID UNIQUE,
  reference TEXT,
  memo TEXT,
  separate_reason TEXT CONSTRAINT deposit_events_separate_nonempty CHECK (btrim(separate_reason) <> ''),
  created_by TEXT NOT NULL CONSTRAINT deposit_events_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_on DATE,
  voided_by TEXT,
  void_reason TEXT,
  CONSTRAINT deposit_events_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id),
  CONSTRAINT deposit_events_account_when CHECK ((account_id IS NOT NULL) = (kind IN ('received', 'interest', 'refunded', 'applied_damages', 'transferred_owner'))),
  CONSTRAINT deposit_events_to_lease_when CHECK ((to_lease_id IS NOT NULL) = (kind = 'transferred_lease') AND to_lease_id IS DISTINCT FROM lease_id),
  CONSTRAINT deposit_events_payment_when CHECK ((payment_id IS NOT NULL) = (kind = 'applied_rent')),
  CONSTRAINT deposit_events_void_all CHECK (
    (voided_on IS NULL AND voided_by IS NULL AND void_reason IS NULL)
    OR (voided_on >= event_date AND btrim(voided_by) <> '' AND btrim(void_reason) <> '' AND voided_by IS NOT NULL AND void_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS deposit_events_entity_idx ON deposit_events (entity_id, event_date);
CREATE INDEX IF NOT EXISTS deposit_events_lease_idx ON deposit_events (lease_id);
CREATE INDEX IF NOT EXISTS deposit_events_to_lease_idx ON deposit_events (to_lease_id) WHERE to_lease_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS deposit_events_opening_key ON deposit_events (lease_id) WHERE kind = 'opening' AND voided_on IS NULL;

-- ── Helpers ────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION deposit_usd(p_cents BIGINT) RETURNS TEXT
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT CASE WHEN p_cents < 0 THEN '-' ELSE '' END || '$' || pg_catalog.to_char(pg_catalog.abs(p_cents)::numeric / 100, 'FM999,999,999,999,990.00') $$;

CREATE OR REPLACE FUNCTION deposit_lease_label(p_lease_id UUID) RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(t.name, 'lease ' || l.id::text) || coalesce(', suite ' || u.suite, '')
    FROM leases l JOIN units u ON u.id = l.unit_id LEFT JOIN tenants t ON t.id = l.tenant_id WHERE l.id = p_lease_id
$$;

-- The one deposits account (S1), or NULL.
CREATE OR REPLACE FUNCTION deposit_account(p_entity_id UUID) RETURNS UUID
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce((SELECT account_id FROM gl_account_roles WHERE entity_id = p_entity_id AND role = 'deposits_held'),
                  (SELECT account_id FROM gl_ar_accounts WHERE entity_id = p_entity_id AND role = 'security_deposit'))
$$;

-- The register: every change to a lease's deposit, from both doors, dated as the books date it.
CREATE OR REPLACE FUNCTION deposit_movements(p_entity_id UUID, p_lease_id UUID)
RETURNS TABLE (lease_id UUID, moved_on DATE, what TEXT, cents BIGINT, source_id UUID, entry_id UUID)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH acct AS (SELECT deposit_account(p_entity_id) AS id),
  ev AS (
    SELECT d.*, CASE WHEN d.kind IN ('opening', 'received', 'interest') THEN 1 ELSE -1 END AS sgn,
           (SELECT p.entry_id FROM gl_document_postings p WHERE p.doc_type = 'deposit_event' AND p.doc_id = d.id AND p.event = 'post') AS post_entry,
           (SELECT p.entry_id FROM gl_document_postings p WHERE p.doc_type = 'deposit_event' AND p.doc_id = d.id AND p.event = 'void') AS void_entry
      FROM deposit_events d WHERE d.entity_id = p_entity_id
       AND (p_lease_id IS NULL OR d.lease_id = p_lease_id OR d.to_lease_id = p_lease_id)
  ), m AS (
    -- Recorded here. A voided opening line never was; any other void is a movement on its own date.
    SELECT ev.lease_id, ev.event_date AS moved_on, ev.kind AS what, ev.sgn * ev.cents AS cents, ev.id AS source_id, ev.post_entry AS entry_id
      FROM ev WHERE ev.kind <> 'opening' OR ev.voided_on IS NULL
    UNION ALL
    SELECT ev.to_lease_id, ev.event_date, 'transferred_in', ev.cents, ev.id, ev.post_entry FROM ev WHERE ev.kind = 'transferred_lease'
    UNION ALL
    SELECT ev.lease_id, ev.voided_on, 'void_' || ev.kind, -ev.sgn * ev.cents, ev.id, ev.void_entry
      FROM ev WHERE ev.voided_on IS NOT NULL AND ev.kind <> 'opening'
    UNION ALL
    SELECT ev.to_lease_id, ev.voided_on, 'void_transferred_in', -ev.cents, ev.id, ev.void_entry
      FROM ev WHERE ev.voided_on IS NOT NULL AND ev.kind = 'transferred_lease'
    UNION ALL
    -- Billed, accrual: the tenant-activity lines on the deposits account.
    SELECT c.lease_id, e.entry_date, 'billed_' || p.kind, sum(l.credit_cents - l.debit_cents)::bigint, c.id, e.id
      FROM gl_ar_postings p JOIN charges c ON c.id = p.source_id JOIN gl_journal_entries e ON e.id = p.entry_id
      JOIN gl_journal_lines l ON l.entry_id = e.id AND l.entity_id = p_entity_id AND l.account_id = (SELECT id FROM acct)
     WHERE p.entity_id = p_entity_id AND p.kind IN ('charge', 'charge_void', 'charge_void_pre')
       AND (p_lease_id IS NULL OR c.lease_id = p_lease_id)
     GROUP BY c.lease_id, e.entry_date, p.kind, c.id, e.id
    UNION ALL
    -- Billed, cash: what each cash event moved into or out of the deposits account.
    SELECT x.lease_id, e.entry_date, 'billed_cash_' || x.kind, sum(l.credit_cents - l.debit_cents)::bigint, x.source_id, e.id
      FROM gl_ar_cash_events x JOIN gl_ar_cash_entries n ON n.event_id = x.id JOIN gl_journal_entries e ON e.id = n.entry_id
      JOIN gl_journal_lines l ON l.entry_id = e.id AND l.entity_id = p_entity_id AND l.account_id = (SELECT id FROM acct)
     WHERE x.entity_id = p_entity_id AND (p_lease_id IS NULL OR x.lease_id = p_lease_id)
     GROUP BY x.lease_id, e.entry_date, x.kind, x.source_id, e.id
    UNION ALL
    -- Billed and paid before the start date, cash: attributed by the AR tie-out (allocation seq 0).
    SELECT z.lease_id, t.as_of, 'billed_before_start', a.cents, a.charge_id, t.opening_entry_id
      FROM gl_ar_tieouts t JOIN gl_entities g ON g.id = t.entity_id AND g.accounting_basis = 'cash'
      CROSS JOIN LATERAL (SELECT DISTINCT c.lease_id FROM gl_ar_tieout_items i JOIN charges c ON c.id = i.source_id
                           WHERE i.entity_id = t.entity_id AND i.kind = 'charge' AND i.counted AND c.type = 'security_deposit'
                             AND (p_lease_id IS NULL OR c.lease_id = p_lease_id)) z
      CROSS JOIN LATERAL gl_ar_cash_alloc(z.lease_id, 0) a
     WHERE t.entity_id = p_entity_id AND a.role = 'security_deposit' AND a.cents <> 0
  )
  SELECT m.lease_id, m.moved_on, m.what, m.cents, m.source_id, m.entry_id FROM m
   WHERE m.cents <> 0 AND (p_lease_id IS NULL OR m.lease_id = p_lease_id)
$$;

-- Billed deposits not yet paid as of a date, by the app's own rule (oldest due date first; a deposit first
-- within a day). total: every live deposit charge. in_books: the part the deposits account already holds
-- (accrual: billed charges that posted or were in the opening balance; cash: none, it holds only cash).
CREATE OR REPLACE FUNCTION deposit_unpaid(p_lease_id UUID, p_as_of DATE, p_except_payment UUID)
RETURNS TABLE (total BIGINT, in_books BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH ent AS (
    SELECT g.accounting_basis, g.ledger_start_date FROM gl_entities g WHERE g.id = gl_lease_entity(p_lease_id)
  ), item AS (
    SELECT c.id, c.type, c.charge_date, c.due_date, gl_exact_cents(c.amount) AS amt, 0 AS bf
      FROM charges c WHERE c.lease_id = p_lease_id AND c.charge_date <= p_as_of AND (c.voided_at IS NULL OR gl_central_date(c.voided_at) > p_as_of)
    UNION ALL
    SELECT b.id, 'balance_forward', b.as_of, b.as_of, gl_exact_cents(b.amount), 1
      FROM balance_forwards b WHERE b.lease_id = p_lease_id AND b.voided_at IS NULL AND b.as_of <= p_as_of AND b.amount > 0
  ), cash AS (
    SELECT coalesce((SELECT sum(gl_exact_cents(p.amount)) FROM payments p
                      WHERE p.lease_id = p_lease_id AND p.payment_date <= p_as_of AND gl_payment_counts(p.method, p.stripe_status)
                        AND p.id IS DISTINCT FROM p_except_payment), 0)
         + coalesce((SELECT sum(-gl_exact_cents(b.amount)) FROM balance_forwards b
                      WHERE b.lease_id = p_lease_id AND b.voided_at IS NULL AND b.as_of <= p_as_of AND b.amount < 0), 0) AS total
  ), ord AS (
    SELECT item.*, coalesce(sum(item.amt) OVER (ORDER BY item.due_date, gl_ar_cash_priority(item.type), item.bf, item.id
                                                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before FROM item
  ), dep AS (
    SELECT ord.id, ord.charge_date, ord.amt - GREATEST(0, LEAST(ord.amt, (SELECT total FROM cash) - ord.before)) AS unpaid
      FROM ord WHERE ord.type = 'security_deposit'
  )
  SELECT coalesce(sum(dep.unpaid), 0)::bigint,
         coalesce(sum(dep.unpaid) FILTER (WHERE (SELECT accounting_basis FROM ent) = 'accrual'
           AND (gl_ar_held('charge', dep.id) OR dep.charge_date < (SELECT ledger_start_date FROM ent))), 0)::bigint
    FROM dep
$$;

-- Voided deposit charges the ledger still holds and, on a cash LLC, returned payments it still counts on leases
-- with a billed deposit: the register will drop when they post. on_date: when the void or return happened.
CREATE OR REPLACE FUNCTION deposit_unposted_reversals(p_entity_id UUID, p_lease_id UUID)
RETURNS TABLE (lease_id UUID, source_id UUID, on_date DATE)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT c.lease_id, c.id, GREATEST(gl_central_date(c.voided_at), c.charge_date)
    FROM charges c JOIN gl_entities g ON g.id = p_entity_id
    LEFT JOIN gl_ar_tieout_items i ON i.kind = 'charge' AND i.source_id = c.id
   WHERE c.type = 'security_deposit' AND c.voided_at IS NOT NULL AND c.amount > 0
     AND (p_lease_id IS NULL OR c.lease_id = p_lease_id) AND gl_lease_entity(c.lease_id) = p_entity_id
     AND (coalesce(i.counted, false)
          OR EXISTS (SELECT 1 FROM gl_ar_postings x WHERE x.kind = 'charge' AND x.source_id = c.id)
          OR EXISTS (SELECT 1 FROM gl_ar_cash_events x WHERE x.kind = 'charge' AND x.source_id = c.id)
          -- accrual, before the tie-out: still inside the opening balance
          OR (g.accounting_basis = 'accrual' AND i.source_id IS NULL AND c.charge_date < g.ledger_start_date AND gl_central_date(c.voided_at) >= g.ledger_start_date))
     AND NOT EXISTS (SELECT 1 FROM gl_ar_postings x WHERE x.kind IN ('charge_void', 'charge_void_pre') AND x.source_id = c.id)
     AND NOT EXISTS (SELECT 1 FROM gl_ar_cash_events x WHERE x.kind = 'charge_void' AND x.source_id = c.id)
  UNION ALL
  SELECT p.lease_id, p.id, GREATEST(coalesce(gl_central_date(p.status_changed_at), p.payment_date), p.payment_date)
    FROM payments p JOIN gl_entities g ON g.id = p_entity_id AND g.accounting_basis = 'cash'
   WHERE p.method = 'ach_stripe' AND p.stripe_status IN ('failed', 'returned')
     AND (p_lease_id IS NULL OR p.lease_id = p_lease_id) AND gl_lease_entity(p.lease_id) = p_entity_id
     AND EXISTS (SELECT 1 FROM charges c WHERE c.lease_id = p.lease_id AND c.type = 'security_deposit' AND c.amount > 0)
     AND (EXISTS (SELECT 1 FROM gl_ar_cash_events x WHERE x.kind = 'payment' AND x.source_id = p.id)
          OR EXISTS (SELECT 1 FROM gl_ar_tieout_items i WHERE i.kind = 'payment' AND i.source_id = p.id AND i.counted))
     AND NOT EXISTS (SELECT 1 FROM gl_ar_cash_events x WHERE x.kind = 'payment_return' AND x.source_id = p.id)
$$;

-- What the tenant owes in the app as of a date (NULL = everything recorded).
CREATE OR REPLACE FUNCTION deposit_tenant_owes(p_lease_id UUID, p_as_of DATE) RETURNS BIGINT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT (coalesce((SELECT sum(gl_exact_cents(c.amount)) FROM charges c WHERE c.lease_id = p_lease_id AND c.voided_at IS NULL AND (p_as_of IS NULL OR c.charge_date <= p_as_of)), 0)
        - coalesce((SELECT sum(gl_exact_cents(p.amount)) FROM payments p WHERE p.lease_id = p_lease_id AND gl_payment_counts(p.method, p.stripe_status) AND (p_as_of IS NULL OR p.payment_date <= p_as_of)), 0)
        + coalesce((SELECT sum(gl_exact_cents(b.amount)) FROM balance_forwards b WHERE b.lease_id = p_lease_id AND b.voided_at IS NULL AND (p_as_of IS NULL OR b.as_of <= p_as_of)), 0))::bigint
$$;

-- Per lease as of a date: held on the books, billed but not collected (inside held), and available.
CREATE OR REPLACE FUNCTION deposit_balances(p_entity_id UUID, p_as_of DATE)
RETURNS TABLE (lease_id UUID, held_cents BIGINT, uncollected_cents BIGINT, available_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT b.lease_id, b.held, u.in_books,
         CASE WHEN EXISTS (SELECT 1 FROM deposit_unposted_reversals(p_entity_id, b.lease_id)) THEN 0 ELSE GREATEST(0, b.held - u.in_books) END
    FROM (SELECT m.lease_id, sum(m.cents)::bigint AS held FROM deposit_movements(p_entity_id, NULL) m WHERE m.moved_on <= p_as_of GROUP BY m.lease_id) b
    CROSS JOIN LATERAL deposit_unpaid(b.lease_id, p_as_of, NULL) u
$$;

-- The company tie: the register's total against the ledger account.
CREATE OR REPLACE FUNCTION deposit_tieout(p_entity_id UUID, p_as_of DATE)
RETURNS TABLE (account_id UUID, register_cents BIGINT, ledger_cents BIGINT, difference_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT x.acct, x.reg, x.gl, x.gl - x.reg FROM (
    SELECT deposit_account(p_entity_id) AS acct,
           (SELECT coalesce(sum(m.cents), 0)::bigint FROM deposit_movements(p_entity_id, NULL) m WHERE m.moved_on <= p_as_of) AS reg,
           -gl_account_balance(p_entity_id, deposit_account(p_entity_id), p_as_of) AS gl) x
$$;

-- Deposits still in the live opening balance (credit-positive); NULL with no live opening balance.
CREATE OR REPLACE FUNCTION deposit_opening_ledger(p_entity_id UUID) RETURNS BIGINT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT (SELECT coalesce(sum(l.credit_cents - l.debit_cents), 0)::bigint FROM gl_journal_lines l WHERE l.entry_id = o.id AND l.account_id = deposit_account(p_entity_id))
    FROM gl_journal_entries o
   WHERE o.entity_id = p_entity_id AND o.source = 'opening_balance'
     AND NOT EXISTS (SELECT 1 FROM gl_journal_entries r WHERE r.reverses_entry_id = o.id)
$$;

-- Deposits the tenant tie-out of a cash LLC already matched to leases (never on the opening list).
CREATE OR REPLACE FUNCTION deposit_billed_before_start(p_entity_id UUID) RETURNS TABLE (lease_id UUID, cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$ SELECT m.lease_id, sum(m.cents)::bigint FROM deposit_movements(p_entity_id, NULL) m WHERE m.what = 'billed_before_start' GROUP BY m.lease_id $$;

-- ── Lines and verification ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION deposit_event_lines(p_event_id UUID) RETURNS TABLE (line_no INTEGER, account_id UUID, debit_cents BIGINT, credit_cents BIGINT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v deposit_events%ROWTYPE;
  v_dep UUID;
  v_other UUID;
BEGIN
  SELECT * INTO v FROM deposit_events WHERE id = p_event_id;
  v_dep := gl_role_account(v.entity_id, 'deposits_held');
  IF v.kind IN ('received', 'interest') THEN
    RETURN QUERY VALUES (1, v.account_id, v.cents, 0::bigint), (2, v_dep, 0::bigint, v.cents);
  ELSIF v.kind <> 'opening' THEN
    v_other := CASE v.kind WHEN 'transferred_lease' THEN v_dep
                           WHEN 'applied_rent' THEN gl_ar_account(v.entity_id, 'undeposited_funds')
                           ELSE v.account_id END;
    RETURN QUERY VALUES (1, v_dep, v.cents, 0::bigint), (2, v_other, 0::bigint, v.cents);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION gl_verify_doc_deposit_event(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  p gl_document_postings%ROWTYPE;
  e gl_journal_entries%ROWTYPE;
  v deposit_events%ROWTYPE;
  v_void BOOLEAN;
BEGIN
  SELECT * INTO p FROM gl_document_postings WHERE id = p_posting_id;
  SELECT * INTO e FROM gl_journal_entries WHERE id = p.entry_id;
  SELECT * INTO v FROM deposit_events WHERE id = p.doc_id;
  v_void := p.reverses_posting_id IS NOT NULL;
  IF v.id IS NULL OR v.kind = 'opening' OR v.entity_id <> p.entity_id OR p.event <> (CASE WHEN v_void THEN 'void' ELSE 'post' END) THEN
    RAISE EXCEPTION 'gl: this posting does not belong to a deposit record of its company' USING ERRCODE = 'check_violation';
  END IF;
  IF e.entry_date IS DISTINCT FROM (CASE WHEN v_void THEN v.voided_on ELSE v.event_date END) THEN
    RAISE EXCEPTION 'gl: the deposit entry is dated %, its record %', e.entry_date, CASE WHEN v_void THEN v.voided_on ELSE v.event_date END USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    (SELECT x.line_no, x.account_id, CASE WHEN v_void THEN x.credit_cents ELSE x.debit_cents END, CASE WHEN v_void THEN x.debit_cents ELSE x.credit_cents END FROM deposit_event_lines(v.id) x
     EXCEPT SELECT l.line_no, l.account_id, l.debit_cents, l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = e.id)
    UNION ALL
    (SELECT l.line_no, l.account_id, l.debit_cents, l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = e.id
     EXCEPT SELECT x.line_no, x.account_id, CASE WHEN v_void THEN x.credit_cents ELSE x.debit_cents END, CASE WHEN v_void THEN x.debit_cents ELSE x.credit_cents END FROM deposit_event_lines(v.id) x)
  ) THEN
    RAISE EXCEPTION 'gl: the deposit entry does not match its record (% %)', v.kind, deposit_usd(v.cents) USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- S3: never below zero on any date. Holds the company row, so two refunds cannot both see the money.
CREATE OR REPLACE FUNCTION deposit_assert_lease(p_entity_id UUID, p_lease_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_on DATE;
  v_bal BIGINT;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record deposits only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  PERFORM 1 FROM gl_entities WHERE id = p_entity_id FOR UPDATE;
  SELECT x.moved_on, x.bal INTO v_on, v_bal FROM (
    SELECT m.moved_on, (sum(sum(m.cents)) OVER (ORDER BY m.moved_on))::bigint AS bal FROM deposit_movements(p_entity_id, p_lease_id) m GROUP BY m.moved_on) x
   WHERE x.bal < 0 ORDER BY x.moved_on LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gl: this would leave the deposit of % at % on %. A deposit cannot go below zero. If tenant activity is not posted yet, post it first; if the deposit was already refunded or applied, void that record first; if the opening list put it on another lease, record it as moved from that lease',
      deposit_lease_label(p_lease_id), deposit_usd(v_bal), v_on USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- S5: from p_from on, the lease holds at least the part that is billed but not collected. p_cents is what the
-- record being checked takes out (NULL when a void takes back money that came in). A negative balance is left to S3, which names it better.
CREATE OR REPLACE FUNCTION deposit_assert_collected(p_entity_id UUID, p_lease_id UUID, p_from DATE, p_cents BIGINT, p_except_payment UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_d DATE;
  v_held BIGINT;
  v_books BIGINT;
BEGIN
  FOR v_d IN SELECT p_from UNION SELECT GREATEST(p_from, gl_today())
             UNION SELECT m.moved_on FROM deposit_movements(p_entity_id, p_lease_id) m WHERE m.moved_on > p_from ORDER BY 1 LOOP
    SELECT u.in_books INTO v_books FROM deposit_unpaid(p_lease_id, v_d, p_except_payment) u;
    CONTINUE WHEN v_books = 0;
    SELECT coalesce(sum(m.cents), 0) INTO v_held FROM deposit_movements(p_entity_id, p_lease_id) m WHERE m.moved_on <= v_d;
    IF v_held >= 0 AND v_held < v_books THEN
      IF p_cents IS NULL THEN
        RAISE EXCEPTION 'gl: after this void, % more of the deposit of % would be refunded or applied by % than was collected. Void the refund or application first', deposit_usd(v_books - v_held), deposit_lease_label(p_lease_id), v_d USING ERRCODE = 'check_violation';
      END IF;
      RAISE EXCEPTION 'gl: only % of the deposit of % had been collected by %; the rest is billed and unpaid', deposit_usd(GREATEST(0, v_held + p_cents - v_books)), deposit_lease_label(p_lease_id), v_d USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION deposit_check_event(p_event_id UUID, p_new BOOLEAN) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v deposit_events%ROWTYPE;
  g gl_entities%ROWTYPE;
  v_dep UUID;
  v_type TEXT;
  v_want TEXT[];
  v_unpaid RECORD;
  v_neg UUID;
  v_list BIGINT;
  v_paid BIGINT;
  v_open BIGINT;
  v_tied BOOLEAN;
BEGIN
  SELECT * INTO v FROM deposit_events WHERE id = p_event_id;
  IF NOT FOUND THEN RETURN; END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record deposits only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT * INTO g FROM gl_entities WHERE id = v.entity_id FOR UPDATE;
  IF gl_lease_entity(v.lease_id) IS DISTINCT FROM v.entity_id THEN
    RAISE EXCEPTION 'gl: this lease does not belong to that company' USING ERRCODE = 'check_violation';
  END IF;
  IF v.to_lease_id IS NOT NULL AND gl_lease_entity(v.to_lease_id) IS DISTINCT FROM v.entity_id THEN
    RAISE EXCEPTION 'gl: the two leases belong to different companies. Record a transfer to a new owner on this lease, then a deposit received on the other' USING ERRCODE = 'check_violation';
  END IF;
  IF g.ledger_start_date IS NULL THEN
    RAISE EXCEPTION 'gl: post the opening balance of % first (Books, Opening balances)', g.name USING ERRCODE = 'check_violation';
  END IF;
  v_dep := gl_role_account(v.entity_id, 'deposits_held');

  IF v.kind = 'opening' THEN
    -- S4
    IF v.event_date <> g.ledger_start_date - 1 OR EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'deposit_event' AND doc_id = v.id) THEN
      RAISE EXCEPTION 'gl: an opening deposit is dated the day before the ledger start and posts nothing' USING ERRCODE = 'check_violation';
    END IF;
    SELECT coalesce(sum(cents), 0) INTO v_list FROM deposit_events WHERE entity_id = v.entity_id AND kind = 'opening' AND voided_on IS NULL;
    v_open := deposit_opening_ledger(v.entity_id);
    v_tied := EXISTS (SELECT 1 FROM gl_ar_tieouts WHERE entity_id = v.entity_id);
    SELECT coalesce(sum(m.cents), 0) INTO v_paid FROM deposit_movements(v.entity_id, NULL) m WHERE m.what = 'billed_before_start';
    IF v_open IS NULL THEN
      RAISE EXCEPTION 'gl: post the opening balance of % first (Books, Opening balances)', g.name USING ERRCODE = 'check_violation';
    END IF;
    IF v_list > 0 AND (v_list + v_paid > v_open OR ((g.accounting_basis = 'accrual' OR v_tied) AND v_list + v_paid <> v_open))
       OR v_list = 0 AND v_tied AND g.accounting_basis = 'cash' AND v_paid <> v_open THEN
      RAISE EXCEPTION 'gl: the opening deposit list is %, plus % already matched in the tenant tie-out, but the opening balance holds % (difference %)',
        deposit_usd(v_list), deposit_usd(v_paid), deposit_usd(v_open), deposit_usd(v_open - v_list - v_paid) USING ERRCODE = 'check_violation';
    END IF;
    -- S6, cash: the next rent check would pay the billed copy and never reach income.
    IF v.voided_on IS NULL AND g.accounting_basis = 'cash' THEN
      SELECT * INTO v_unpaid FROM deposit_unpaid(v.lease_id, v.event_date, NULL);
      IF v_unpaid.total > 0 AND EXISTS (SELECT 1 FROM charges c WHERE c.lease_id = v.lease_id AND c.type = 'security_deposit' AND c.voided_at IS NULL AND c.amount > 0 AND c.charge_date <= v.event_date) THEN
        RAISE EXCEPTION 'gl: % is on the opening list, but the app also shows % of a deposit billed before the books start and unpaid. If it is the same deposit, void that charge; if it is a second one, void it and bill it again dated after the start', deposit_lease_label(v.lease_id), deposit_usd(v_unpaid.total) USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    -- S3 for the leases left off the list too (a billed one voided since the start).
    IF v_list > 0 THEN
      SELECT m.lease_id INTO v_neg FROM deposit_movements(v.entity_id, NULL) m GROUP BY m.lease_id HAVING sum(m.cents) < 0 ORDER BY m.lease_id LIMIT 1;
      IF FOUND THEN PERFORM deposit_assert_lease(v.entity_id, v_neg); END IF;
    END IF;
    PERFORM deposit_assert_lease(v.entity_id, v.lease_id);
    RETURN;
  END IF;

  -- Record and postings agree (a direct INSERT or UPDATE without its posting is refused).
  IF NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'deposit_event' AND doc_id = v.id AND event = 'post')
     OR (v.voided_on IS NOT NULL) <> EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'deposit_event' AND doc_id = v.id AND event = 'void') THEN
    RAISE EXCEPTION 'gl: a deposit record and its ledger entry are written together' USING ERRCODE = 'check_violation';
  END IF;

  IF v.account_id IS NOT NULL THEN
    SELECT account_type INTO v_type FROM gl_accounts WHERE id = v.account_id;
    v_want := CASE v.kind WHEN 'interest' THEN ARRAY['expense'] WHEN 'applied_damages' THEN ARRAY['income', 'expense'] ELSE ARRAY['asset', 'liability'] END;
    IF NOT v_type = ANY (v_want) OR v.account_id = v_dep
       OR EXISTS (SELECT 1 FROM gl_account_roles WHERE entity_id = v.entity_id AND account_id = v.account_id AND role IN ('accounts_payable', 'due_from_affiliates', 'due_to_affiliates'))
       OR EXISTS (SELECT 1 FROM gl_ar_accounts WHERE entity_id = v.entity_id AND account_id = v.account_id AND role IN ('ar', 'prepaid_rent')) THEN
      RAISE EXCEPTION 'gl: choose % account for this (not tenant receivables, prepaid rent, payables, due to or from affiliates, or the deposits account itself)',
        CASE v.kind WHEN 'interest' THEN 'an expense' WHEN 'applied_damages' THEN 'an income or repair expense' ELSE 'the bank or other balance sheet' END USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF v.voided_on IS NULL AND p_new THEN
    IF v.kind = 'received' THEN
      -- S6
      SELECT * INTO v_unpaid FROM deposit_unpaid(v.lease_id, gl_today(), NULL);
      IF v_unpaid.total > 0 THEN
        RAISE EXCEPTION 'gl: % already has a deposit billed with % unpaid. Record this check under Payments, so the deposit is not counted twice', deposit_lease_label(v.lease_id), deposit_usd(v_unpaid.total) USING ERRCODE = 'check_violation';
      END IF;
      IF v.separate_reason IS NULL AND EXISTS (SELECT 1 FROM charges WHERE lease_id = v.lease_id AND type = 'security_deposit' AND voided_at IS NULL AND amount > 0) THEN
        RAISE EXCEPTION 'gl: % already has a billed deposit that was paid. If this is separate money, say why; otherwise it is already counted', deposit_lease_label(v.lease_id) USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v.kind NOT IN ('interest') THEN
      -- S5
      IF EXISTS (SELECT 1 FROM deposit_unposted_reversals(v.entity_id, v.lease_id)) THEN
        RAISE EXCEPTION 'gl: % has a voided deposit charge or a returned payment that is not in the ledger yet. Post tenant activity first (Books, Post tenant activity)', deposit_lease_label(v.lease_id) USING ERRCODE = 'check_violation';
      END IF;
      PERFORM deposit_assert_collected(v.entity_id, v.lease_id, v.event_date, v.cents, v.payment_id);
    END IF;
  ELSIF v.voided_on IS NOT NULL AND v.kind IN ('received', 'interest', 'transferred_lease') THEN
    PERFORM deposit_assert_collected(v.entity_id, CASE v.kind WHEN 'transferred_lease' THEN v.to_lease_id ELSE v.lease_id END, v.voided_on, NULL, NULL);
  END IF;

  IF v.kind = 'applied_rent' THEN
    IF v.voided_on IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM payments WHERE id = v.payment_id) THEN
        RAISE EXCEPTION 'gl: a voided deposit application takes its payment with it' USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      IF NOT EXISTS (SELECT 1 FROM gl_ar_tieouts WHERE entity_id = v.entity_id) THEN
        RAISE EXCEPTION 'gl: confirm the tenant tie-out for % first (Books, Post tenant activity)', g.name USING ERRCODE = 'check_violation';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = v.payment_id AND p.lease_id = v.lease_id AND p.payment_date = v.event_date AND p.method = 'other'
                       AND gl_exact_cents(p.amount) = v.cents AND p.idempotency_key = 'deposit-apply:' || v.id::text) THEN
        RAISE EXCEPTION 'gl: the deposit application and its payment do not match' USING ERRCODE = 'check_violation';
      END IF;
      SELECT * INTO v_unpaid FROM deposit_unpaid(v.lease_id, gl_today(), v.payment_id);
      IF v_unpaid.total > 0 THEN
        RAISE EXCEPTION 'gl: % still owes % of the billed deposit, which this money would pay first. Void that charge or collect it before applying the deposit', deposit_lease_label(v.lease_id), deposit_usd(v_unpaid.total) USING ERRCODE = 'check_violation';
      END IF;
      v_open := LEAST(deposit_tenant_owes(v.lease_id, v.event_date), deposit_tenant_owes(v.lease_id, NULL));
      IF v_open < 0 THEN
        RAISE EXCEPTION 'gl: % owes only %, less than the % applied', deposit_lease_label(v.lease_id), deposit_usd(GREATEST(0, v_open + v.cents)), deposit_usd(v.cents) USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  PERFORM deposit_assert_lease(v.entity_id, v.lease_id);
  IF v.to_lease_id IS NOT NULL THEN
    PERFORM deposit_assert_lease(v.entity_id, v.to_lease_id);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION deposit_events_checked() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM deposit_check_event(NEW.id, TG_OP = 'INSERT');
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS deposit_events_check ON deposit_events;
CREATE CONSTRAINT TRIGGER deposit_events_check AFTER INSERT OR UPDATE ON deposit_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION deposit_events_checked();

-- S7: only the void columns, and a first separate_reason, can ever be written.
CREATE OR REPLACE FUNCTION deposit_events_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_free TEXT[] := ARRAY['voided_on', 'voided_by', 'void_reason', 'separate_reason'];
BEGIN
  -- An UPDATE does not touch the company row by itself, so wait here for anyone signing its month-end close.
  PERFORM 1 FROM gl_entities WHERE id = OLD.entity_id FOR SHARE;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: a deposit record cannot be deleted; void it' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) OPERATOR(pg_catalog.-) v_free) IS DISTINCT FROM (to_jsonb(OLD) OPERATOR(pg_catalog.-) v_free)
     OR OLD.voided_on IS NOT NULL
     OR (OLD.separate_reason IS NOT NULL AND NEW.separate_reason IS DISTINCT FROM OLD.separate_reason) THEN
    RAISE EXCEPTION 'gl: a deposit record cannot change once posted; void it and record it again' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.kind = 'opening' AND NEW.voided_on IS NOT NULL AND EXISTS (SELECT 1 FROM gl_periods WHERE entity_id = OLD.entity_id AND status = 'locked') THEN
    RAISE EXCEPTION 'gl: a month of this company is locked, so its opening deposit list stays. To correct a lease, record the deposit as moved to another lease' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS deposit_events_immutable ON deposit_events;
CREATE TRIGGER deposit_events_immutable BEFORE UPDATE OR DELETE ON deposit_events FOR EACH ROW EXECUTE FUNCTION deposit_events_guard();
DROP TRIGGER IF EXISTS deposit_events_no_truncate ON deposit_events;
CREATE TRIGGER deposit_events_no_truncate BEFORE TRUNCATE ON deposit_events FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

-- S2, S3, S6 from the ledger's side: every line on the deposits account, whoever posts it.
CREATE OR REPLACE FUNCTION deposit_assert_line() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_src TEXT;
  v_root UUID := NEW.entry_id;
  v_lease UUID;
  v_ev RECORD;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM gl_account_roles WHERE entity_id = NEW.entity_id AND role = 'deposits_held' AND account_id = NEW.account_id) THEN
    RETURN NULL;
  END IF;
  SELECT source INTO v_src FROM gl_journal_entries WHERE id = NEW.entry_id;
  IF v_src = 'manual' OR (v_src = 'document' AND NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE entry_id = NEW.entry_id AND doc_type = 'deposit_event')) THEN
    RAISE EXCEPTION 'gl: the security deposits account is kept per lease. Record this under Books, Security deposits instead' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce((SELECT c.lease_id FROM gl_ar_postings p JOIN charges c ON c.id = p.source_id WHERE p.entry_id = v_root AND p.kind LIKE 'charge%'),
                  (SELECT x.lease_id FROM gl_ar_cash_entries n JOIN gl_ar_cash_events x ON x.id = n.event_id WHERE n.entry_id = v_root)) INTO v_lease;
  IF v_lease IS NULL OR NOT EXISTS (SELECT 1 FROM deposit_events WHERE lease_id = v_lease OR to_lease_id = v_lease
       -- Billed deposits alone go below zero one way: billed before the start, then left off the opening list.
       OR (NEW.debit_cents > 0 AND entity_id = NEW.entity_id AND kind = 'opening' AND voided_on IS NULL)) THEN
    RETURN NULL;  -- not tenant activity, or nothing recorded here
  END IF;
  IF NEW.credit_cents > 0 THEN
    SELECT d.cents, d.event_date INTO v_ev FROM deposit_events d
     WHERE d.lease_id = v_lease AND d.kind = 'received' AND d.voided_on IS NULL AND d.separate_reason IS NULL ORDER BY d.event_date LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gl: the deposit of % was recorded as received on % (%) and is also billed. Void one of them, or confirm under Security deposits that they are separate',
        deposit_lease_label(v_lease), v_ev.event_date, deposit_usd(v_ev.cents) USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  PERFORM deposit_assert_lease(NEW.entity_id, v_lease);
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS gl_journal_lines_deposit_check ON gl_journal_lines;
CREATE CONSTRAINT TRIGGER gl_journal_lines_deposit_check AFTER INSERT ON gl_journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION deposit_assert_line();

-- S1
CREATE OR REPLACE FUNCTION deposit_guard_account() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_other UUID;
BEGIN
  IF TG_OP <> 'DELETE' AND NEW.role NOT IN ('deposits_held', 'security_deposit', 'due_from_affiliates', 'due_to_affiliates') THEN RETURN NEW; END IF;
  PERFORM 1 FROM gl_entities WHERE id = (CASE WHEN TG_OP = 'DELETE' THEN OLD.entity_id ELSE NEW.entity_id END) FOR UPDATE;
  IF TG_TABLE_NAME = 'gl_account_roles' THEN
    IF TG_OP <> 'INSERT' AND OLD.role = 'deposits_held' AND (TG_OP = 'DELETE' OR NEW.account_id <> OLD.account_id)
       AND EXISTS (SELECT 1 FROM deposit_events WHERE entity_id = OLD.entity_id) THEN
      RAISE EXCEPTION 'gl: this company has deposit records; its deposits account can no longer change' USING ERRCODE = 'restrict_violation';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NEW.role <> 'deposits_held' THEN RETURN NEW; END IF;
    SELECT account_id INTO v_other FROM gl_ar_accounts WHERE entity_id = NEW.entity_id AND role = 'security_deposit';
  ELSE
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NEW.role <> 'security_deposit' THEN RETURN NEW; END IF;
    SELECT account_id INTO v_other FROM gl_account_roles WHERE entity_id = NEW.entity_id AND role = 'deposits_held';
  END IF;
  IF v_other IS NOT NULL AND v_other <> NEW.account_id THEN
    RAISE EXCEPTION 'gl: billed deposits and recorded deposits must use the same account for a company' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_account_roles_deposit_guard ON gl_account_roles;
CREATE TRIGGER gl_account_roles_deposit_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_account_roles FOR EACH ROW EXECUTE FUNCTION deposit_guard_account();
DROP TRIGGER IF EXISTS gl_ar_accounts_deposit_guard ON gl_ar_accounts;
CREATE TRIGGER gl_ar_accounts_deposit_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_ar_accounts FOR EACH ROW EXECUTE FUNCTION deposit_guard_account();

-- The payment an application wrote cannot change or go while the application stands.
CREATE OR REPLACE FUNCTION deposit_guard_payment() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM deposit_events WHERE payment_id = OLD.id AND voided_on IS NULL)
     AND (TG_OP = 'DELETE' OR NEW.id <> OLD.id OR NEW.lease_id <> OLD.lease_id OR NEW.amount <> OLD.amount OR NEW.payment_date <> OLD.payment_date
          OR NEW.method <> OLD.method OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key) THEN
    RAISE EXCEPTION 'gl: this payment is a security deposit applied to rent; void it under Security deposits instead' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
DROP TRIGGER IF EXISTS payments_deposit_guard ON payments;
CREATE TRIGGER payments_deposit_guard BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION deposit_guard_payment();

-- close_check_deposits reads whether a company's leases state a deposit, so a lease that starts to waits for a
-- close being signed. (to_jsonb: the ledger's own test schema has no security_deposit column.)
CREATE OR REPLACE FUNCTION deposit_lease_lock() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new TEXT := to_jsonb(NEW) OPERATOR(pg_catalog.->>) 'security_deposit'::text;
BEGIN
  IF v_new IS NOT NULL AND (TG_OP = 'INSERT' OR v_new IS DISTINCT FROM (to_jsonb(OLD) OPERATOR(pg_catalog.->>) 'security_deposit'::text)) THEN
    PERFORM 1 FROM gl_entities WHERE id = (SELECT p.gl_entity_id FROM units u JOIN properties p ON p.id = u.property_id WHERE u.id = NEW.unit_id) FOR SHARE;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS leases_deposit_lock ON leases;
CREATE TRIGGER leases_deposit_lock BEFORE INSERT OR UPDATE ON leases FOR EACH ROW EXECUTE FUNCTION deposit_lease_lock();

-- ── Write path ─────────────────────────────────────────────────────────────────────────────────
-- p_id is the caller's request id: sending the same record twice records it once.
CREATE OR REPLACE FUNCTION deposit_record(
  p_id UUID, p_lease_id UUID, p_kind TEXT, p_event_date DATE, p_cents BIGINT, p_account_id UUID, p_to_lease_id UUID,
  p_reference TEXT, p_memo TEXT, p_separate_reason TEXT, p_by TEXT
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entity UUID;
  v_old deposit_events%ROWTYPE;
  v_pay UUID;
  v_key TEXT := 'deposit-apply:' || p_id::text;
  v_label TEXT;
BEGIN
  IF p_kind IS NULL OR p_kind = 'opening' THEN
    RAISE EXCEPTION 'gl: enter opening deposits with the opening list' USING ERRCODE = 'check_violation';
  END IF;
  v_entity := gl_lock_lease_entity(p_lease_id);
  IF v_entity IS NULL THEN
    RAISE EXCEPTION 'gl: this lease''s property has no company in Books yet' USING ERRCODE = 'check_violation';
  END IF;
  IF p_to_lease_id IS NOT NULL THEN PERFORM gl_lock_lease_entity(p_to_lease_id); END IF;
  PERFORM 1 FROM gl_entities WHERE id = v_entity FOR UPDATE;
  SELECT * INTO v_old FROM deposit_events WHERE id = p_id;
  IF FOUND THEN
    IF v_old.lease_id = p_lease_id AND v_old.kind = p_kind AND v_old.event_date = p_event_date AND v_old.cents = p_cents
       AND v_old.account_id IS NOT DISTINCT FROM p_account_id AND v_old.to_lease_id IS NOT DISTINCT FROM p_to_lease_id
       AND v_old.voided_on IS NULL THEN
      RETURN p_id;
    END IF;
    RAISE EXCEPTION 'gl: that request was already used for a different deposit record' USING ERRCODE = 'unique_violation';
  END IF;
  -- The tenant-side deposits account, if chosen, is the one to use.
  INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by)
    SELECT v_entity, 'deposits_held', a.account_id, p_by FROM gl_ar_accounts a WHERE a.entity_id = v_entity AND a.role = 'security_deposit'
    ON CONFLICT (entity_id, role) DO NOTHING;
  PERFORM gl_role_account(v_entity, 'deposits_held');
  v_label := deposit_lease_label(p_lease_id);

  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check DEFERRED;
  IF p_kind = 'applied_rent' THEN
    IF p_event_date > gl_today() THEN
      RAISE EXCEPTION 'gl: % is in the future', p_event_date USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO payments (lease_id, payment_date, amount, method, idempotency_key)
      VALUES (p_lease_id, p_event_date, p_cents::numeric / 100, 'other', v_key) RETURNING id INTO v_pay;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.payments'::regclass AND attname = 'notes' AND NOT attisdropped) THEN
      EXECUTE 'UPDATE public.payments SET notes = $1 WHERE id = $2' USING 'Security deposit applied', v_pay;
    END IF;
  END IF;
  INSERT INTO deposit_events (id, entity_id, lease_id, kind, event_date, cents, account_id, to_lease_id, payment_id, reference, memo, separate_reason, created_by)
    VALUES (p_id, v_entity, p_lease_id, p_kind, p_event_date, p_cents, p_account_id, p_to_lease_id, v_pay,
            NULLIF(btrim(p_reference), ''), NULLIF(btrim(p_memo), ''), NULLIF(btrim(p_separate_reason), ''), p_by);
  PERFORM gl_post_document(v_entity, p_event_date,
    'Security deposit ' || CASE p_kind WHEN 'received' THEN 'received' WHEN 'interest' THEN 'interest owed' WHEN 'refunded' THEN 'refunded'
      WHEN 'applied_rent' THEN 'applied to unpaid charges' WHEN 'applied_damages' THEN 'applied to damages'
      WHEN 'transferred_lease' THEN 'moved to another lease' ELSE 'transferred to new owner' END || ': ' || v_label || coalesce(' (' || NULLIF(btrim(p_reference), '') || ')', ''),
    'deposit_event', p_id, 'post', p_by,
    (SELECT jsonb_agg(jsonb_build_object('account_id', x.account_id, 'debit_cents', x.debit_cents, 'credit_cents', x.credit_cents) ORDER BY x.line_no) FROM deposit_event_lines(p_id) x));
  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify IMMEDIATE;
  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify DEFERRED;
  RETURN p_id;
END;
$$;

CREATE OR REPLACE FUNCTION deposit_void(p_id UUID, p_void_date DATE, p_reason TEXT, p_by TEXT) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v deposit_events%ROWTYPE;
  v_entry UUID;
  v_by DATE;
BEGIN
  SELECT * INTO v FROM deposit_events WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: deposit record not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM 1 FROM gl_entities WHERE id = v.entity_id FOR UPDATE;
  SELECT * INTO v FROM deposit_events WHERE id = p_id;
  IF v.voided_on IS NOT NULL THEN
    RAISE EXCEPTION 'gl: this deposit record is already void' USING ERRCODE = 'unique_violation';
  END IF;
  IF v.kind = 'opening' THEN
    RAISE EXCEPTION 'gl: void the whole opening list, then enter it again' USING ERRCODE = 'check_violation';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'gl: say why this is being voided' USING ERRCODE = 'check_violation';
  END IF;
  IF p_void_date IS NULL OR p_void_date < v.event_date OR p_void_date > gl_today() THEN
    RAISE EXCEPTION 'gl: a void is dated from % to today, not %', v.event_date, p_void_date USING ERRCODE = 'check_violation';
  END IF;
  -- S3 for the days in between: once the bill for this deposit is void, money put back only later would leave the
  -- deposit short from the one day to the other, and neither date can change after that.
  IF v.kind NOT IN ('received', 'interest') THEN
    SELECT min(gl_first_open_date(v.entity_id, GREATEST(r.on_date, v.event_date))) INTO v_by
      FROM deposit_unposted_reversals(v.entity_id, v.lease_id) r JOIN charges c ON c.id = r.source_id;
    IF p_void_date > v_by THEN
      RAISE EXCEPTION 'gl: the bill for this deposit was voided and is not in the books yet. Post tenant activity first, then try your date again. If that is refused, use this: Date this void % or earlier, so the deposit is never short', v_by USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF v.payment_id IS NOT NULL THEN
    PERFORM 1 FROM payments WHERE id = v.payment_id FOR UPDATE;
    IF gl_ar_held('payment', v.payment_id) THEN
      RAISE EXCEPTION 'gl: this application is already posted in tenant activity and cannot be voided. To restore the deposit, bill the tenant a security deposit charge for the same amount' USING ERRCODE = 'restrict_violation';
    END IF;
    IF pg_catalog.date_trunc('month', p_void_date::timestamp) <> pg_catalog.date_trunc('month', v.event_date::timestamp)
       AND gl_first_open_date(v.entity_id, v.event_date) = v.event_date THEN
      RAISE EXCEPTION 'gl: date this void in the month of the application (%), because its payment is removed as if it never happened', pg_catalog.to_char(v.event_date::timestamp, 'YYYY-MM') USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check DEFERRED;
  UPDATE deposit_events SET voided_on = p_void_date, voided_by = p_by, void_reason = btrim(p_reason) WHERE id = p_id;
  v_entry := gl_void_document('deposit_event', p_id, 'post', 'void', p_void_date, 'Voided deposit record: ' || btrim(p_reason), p_by);
  IF v.payment_id IS NOT NULL THEN
    DELETE FROM payments WHERE id = v.payment_id;
  END IF;
  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify IMMEDIATE;
  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify DEFERRED;
  RETURN v_entry;
END;
$$;

CREATE OR REPLACE FUNCTION deposit_confirm_separate(p_id UUID, p_reason TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'gl: say why the two deposits are separate' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE deposit_events SET separate_reason = btrim(p_reason) WHERE id = p_id AND kind = 'received' AND voided_on IS NULL AND separate_reason IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: there is no live received deposit waiting for this confirmation' USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;

-- The opening list, whole. p_rows: [{lease_id, cents}].
CREATE OR REPLACE FUNCTION deposit_set_opening(p_entity_id UUID, p_rows JSONB, p_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
  v_id UUID;
  v_n INTEGER;
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'gl: the opening deposit list is empty' USING ERRCODE = 'check_violation';
  END IF;
  FOR v_id IN SELECT DISTINCT (r.value OPERATOR(pg_catalog.->>) 'lease_id'::text)::uuid AS x FROM jsonb_array_elements(p_rows) r ORDER BY x LOOP
    PERFORM gl_lock_lease_entity(v_id);
  END LOOP;
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = p_entity_id FOR UPDATE;
  IF v_start IS NULL THEN
    RAISE EXCEPTION 'gl: post this company''s opening balance first' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM deposit_events WHERE entity_id = p_entity_id AND kind = 'opening' AND voided_on IS NULL) THEN
    RAISE EXCEPTION 'gl: this company already has an opening deposit list; void it before entering a new one' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by)
    SELECT p_entity_id, 'deposits_held', a.account_id, p_by FROM gl_ar_accounts a WHERE a.entity_id = p_entity_id AND a.role = 'security_deposit'
    ON CONFLICT (entity_id, role) DO NOTHING;
  SET CONSTRAINTS deposit_events_check DEFERRED;
  INSERT INTO deposit_events (entity_id, lease_id, kind, event_date, cents, created_by)
    SELECT p_entity_id, (r.value OPERATOR(pg_catalog.->>) 'lease_id'::text)::uuid, 'opening', v_start - 1, (r.value OPERATOR(pg_catalog.->>) 'cents'::text)::bigint, p_by
      FROM jsonb_array_elements(p_rows) r;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  SET CONSTRAINTS deposit_events_check IMMEDIATE;
  SET CONSTRAINTS deposit_events_check DEFERRED;
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION deposit_void_opening(p_entity_id UUID, p_reason TEXT, p_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n INTEGER;
BEGIN
  PERFORM 1 FROM gl_entities WHERE id = p_entity_id FOR UPDATE;
  SET CONSTRAINTS deposit_events_check DEFERRED;
  UPDATE deposit_events SET voided_on = event_date, voided_by = p_by, void_reason = btrim(p_reason)
   WHERE entity_id = p_entity_id AND kind = 'opening' AND voided_on IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'gl: this company has no opening deposit list' USING ERRCODE = 'no_data_found';
  END IF;
  SET CONSTRAINTS deposit_events_check IMMEDIATE;
  SET CONSTRAINTS deposit_events_check DEFERRED;
  RETURN v_n;
END;
$$;

-- S8: 0032's rule, plus deposit records.
CREATE OR REPLACE FUNCTION gl_lease_ar_held(p_lease_id UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM charges c WHERE c.lease_id = p_lease_id AND gl_ar_held('charge', c.id))
      OR EXISTS (SELECT 1 FROM payments p WHERE p.lease_id = p_lease_id AND gl_ar_held('payment', p.id))
      OR EXISTS (SELECT 1 FROM balance_forwards b WHERE b.lease_id = p_lease_id AND gl_ar_held('balance_forward', b.id))
      OR EXISTS (SELECT 1 FROM deposit_events d WHERE d.lease_id = p_lease_id OR d.to_lease_id = p_lease_id)
$$;

-- 0032's tie-out re-check, unchanged except that a cash LLC's deposits also count the opening list.
CREATE OR REPLACE FUNCTION gl_check_ar_tieout(p_entity_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ent gl_entities%ROWTYPE;
  v_tie gl_ar_tieouts%ROWTYPE;
  v_ctl UUID;
  v_app BIGINT;
  v_gl BIGINT;
  v_dep UUID;
  v_dep_app BIGINT;
  v_dep_gl BIGINT := 0;
  v_late RECORD;
  v_replay BIGINT;
BEGIN
  SELECT * INTO v_tie FROM gl_ar_tieouts WHERE entity_id = p_entity_id;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO v_ent FROM gl_entities WHERE id = p_entity_id;
  IF v_ent.ledger_start_date IS DISTINCT FROM v_tie.as_of + 1
     OR NOT EXISTS (SELECT 1 FROM gl_journal_entries o WHERE o.id = v_tie.opening_entry_id AND o.entity_id = p_entity_id AND o.source = 'opening_balance'
                       AND NOT EXISTS (SELECT 1 FROM gl_journal_entries r WHERE r.reverses_entry_id = o.id)) THEN
    RAISE EXCEPTION 'gl: the AR tie-out must be measured against the entity''s live opening balance, the day before its start date' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT i.kind, i.source_id, i.cents, i.counted FROM gl_ar_tieout_items i WHERE i.entity_id = p_entity_id
             EXCEPT SELECT s.kind, s.source_id, s.cents, s.counted FROM gl_ar_tieout_source(p_entity_id, v_tie.as_of) s)
     OR EXISTS (SELECT s.kind, s.source_id, s.cents, s.counted FROM gl_ar_tieout_source(p_entity_id, v_tie.as_of) s
             EXCEPT SELECT i.kind, i.source_id, i.cents, i.counted FROM gl_ar_tieout_items i WHERE i.entity_id = p_entity_id) THEN
    RAISE EXCEPTION 'gl: the AR tie-out snapshot does not match the pre-start charges, payments and balance forwards (one changed meanwhile); confirm the tie-out again'
      USING ERRCODE = 'check_violation';
  END IF;
  -- BF7: a live balance forward dated after the tie-out date would be in the app balance but in
  -- neither the snapshot nor any posting.
  SELECT b.lease_id, b.as_of INTO v_late FROM balance_forwards b
   WHERE b.voided_at IS NULL AND b.as_of > v_tie.as_of AND gl_lease_entity(b.lease_id) = p_entity_id
   ORDER BY b.as_of, b.lease_id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gl: lease % has a balance forward from QuickBooks dated %, after the AR tie-out date %; void it and import it again as of % or earlier',
      v_late.lease_id, v_late.as_of, v_tie.as_of, v_tie.as_of USING ERRCODE = 'check_violation';
  END IF;
  v_ctl := gl_ar_account(p_entity_id, CASE WHEN v_ent.accounting_basis = 'accrual' THEN 'ar' ELSE 'prepaid_rent' END);
  IF v_ent.accounting_basis = 'accrual' THEN
    SELECT coalesce(sum(CASE WHEN s.kind = 'payment' THEN -s.cents ELSE s.cents END) FILTER (WHERE s.counted), 0) INTO v_app
      FROM gl_ar_tieout_source(p_entity_id, v_tie.as_of) s;
    SELECT coalesce(sum(l.debit_cents - l.credit_cents), 0) INTO v_gl
      FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE l.account_id = v_ctl AND e.entity_id = p_entity_id AND e.entry_date <= v_tie.as_of;
  ELSE
    SELECT coalesce(sum(GREATEST(0, x.cash - x.billed)), 0) INTO v_app FROM (
      SELECT s.lease_id,
             coalesce(sum(s.cents) FILTER (WHERE s.kind = 'payment' AND s.counted), 0)
               + coalesce(sum(-s.cents) FILTER (WHERE s.kind = 'balance_forward' AND s.counted AND s.cents < 0), 0) AS cash,
             coalesce(sum(s.cents) FILTER (WHERE s.kind = 'charge' AND s.counted), 0)
               + coalesce(sum(s.cents) FILTER (WHERE s.kind = 'balance_forward' AND s.counted AND s.cents > 0), 0) AS billed
        FROM gl_ar_tieout_source(p_entity_id, v_tie.as_of) s GROUP BY s.lease_id) x;
    SELECT coalesce(sum(l.credit_cents - l.debit_cents), 0) INTO v_gl
      FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE l.account_id = v_ctl AND e.entity_id = p_entity_id AND e.entry_date <= v_tie.as_of;
  END IF;
  IF v_app <> v_tie.app_ar_cents OR v_gl <> v_tie.gl_ar_cents OR v_app <> v_gl THEN
    RAISE EXCEPTION 'gl: the AR tie-out totals do not match the snapshot and the ledger (app % / ledger % cents)', v_app, v_gl USING ERRCODE = 'check_violation';
  END IF;
  IF v_ent.accounting_basis = 'cash' THEN
    -- BF4: the snapshot's tenant credits are exactly the replay's starting credit.
    SELECT coalesce(sum(a.cents), 0) INTO v_replay
      FROM (SELECT DISTINCT s.lease_id FROM gl_ar_tieout_source(p_entity_id, v_tie.as_of) s) l, LATERAL gl_ar_cash_alloc(l.lease_id, 0) a
     WHERE a.role = 'prepaid_rent';
    IF v_replay <> v_app THEN
      RAISE EXCEPTION 'gl: tenant credits (% cents) do not match the replay''s starting point (% cents)', v_app, v_replay USING ERRCODE = 'check_violation';
    END IF;
    -- BF2: a counted positive balance forward needs an income account before any cash can pay it.
    IF EXISTS (SELECT 1 FROM gl_ar_tieout_items i WHERE i.entity_id = p_entity_id AND i.kind = 'balance_forward' AND i.counted AND i.cents > 0) THEN
      PERFORM gl_ar_account(p_entity_id, 'balance_forward');
    END IF;
    -- Ratified 2026-11-11: paid pre-start security deposits tie to the deposits account too.
    SELECT coalesce(sum(a.cents), 0) INTO v_dep_app
      FROM (SELECT DISTINCT s.lease_id FROM gl_ar_tieout_source(p_entity_id, v_tie.as_of) s) l, LATERAL gl_ar_cash_alloc(l.lease_id, 0) a
     WHERE a.role = 'security_deposit';
    -- 0047: plus the opening deposit list (deposits that were never billed in the app).
    v_dep_app := v_dep_app + (SELECT coalesce(sum(d.cents), 0) FROM deposit_events d WHERE d.entity_id = p_entity_id AND d.kind = 'opening' AND d.voided_on IS NULL);
    v_dep := deposit_account(p_entity_id);
    IF v_dep IS NULL AND v_dep_app <> 0 THEN
      v_dep := gl_ar_account(p_entity_id, 'security_deposit');  -- raises: map the role
    END IF;
    IF v_dep IS NOT NULL THEN
      SELECT coalesce(sum(l.credit_cents - l.debit_cents), 0) INTO v_dep_gl
        FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
       WHERE l.account_id = v_dep AND e.entity_id = p_entity_id AND e.entry_date <= v_tie.as_of;
    END IF;
    IF v_dep_app <> v_dep_gl THEN
      RAISE EXCEPTION 'gl: deposits do not tie: the app shows % cents of paid security deposits as of %, the ledger''s security deposits account % cents (difference % cents)',
        v_dep_app, v_tie.as_of, v_dep_gl, v_dep_app - v_dep_gl USING ERRCODE = 'check_violation';
    END IF;
  END IF;
END;
$$;

-- ══ OWNER FUNDS ════════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS owner_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CONSTRAINT owner_members_name_nonempty CHECK (btrim(name) <> ''),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS owner_members_name_key ON owner_members (lower(btrim(name)));

-- Percentages in units of 0.000001% (100% = 100,000,000), one complete set per company and effective date.
CREATE TABLE IF NOT EXISTS owner_ownership_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  effective_from DATE NOT NULL CONSTRAINT owner_ownership_sets_date_range CHECK (effective_from BETWEEN DATE '1950-01-01' AND DATE '2100-12-31'),
  created_by TEXT NOT NULL CONSTRAINT owner_ownership_sets_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT owner_ownership_sets_once UNIQUE (entity_id, effective_from),
  CONSTRAINT owner_ownership_sets_entity_key UNIQUE (entity_id, id)
);
CREATE TABLE IF NOT EXISTS owner_ownership_shares (
  set_id UUID NOT NULL REFERENCES owner_ownership_sets(id) ON DELETE CASCADE,
  member_id UUID NOT NULL REFERENCES owner_members(id),
  share_units BIGINT NOT NULL CONSTRAINT owner_ownership_shares_range CHECK (share_units > 0 AND share_units <= 100000000),
  PRIMARY KEY (set_id, member_id)
);

CREATE TABLE IF NOT EXISTS owner_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CONSTRAINT owner_transfers_kind_check CHECK (kind IN ('intercompany', 'distribution', 'contribution')),
  treatment TEXT CONSTRAINT owner_transfers_treatment_check CHECK (treatment IN ('loan', 'repayment', 'equity')),
  from_entity_id UUID REFERENCES gl_entities(id),
  from_account_id UUID,
  from_set_id UUID,
  to_entity_id UUID REFERENCES gl_entities(id),
  to_account_id UUID,
  to_set_id UUID,
  transfer_date DATE NOT NULL,
  cents BIGINT NOT NULL CONSTRAINT owner_transfers_cents_check CHECK (cents > 0 AND cents <= 100000000000000),
  reference TEXT,
  memo TEXT,
  split_reason TEXT CONSTRAINT owner_transfers_split_reason_nonempty CHECK (btrim(split_reason) <> ''),
  created_by TEXT NOT NULL CONSTRAINT owner_transfers_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_on DATE,
  voided_by TEXT,
  void_reason TEXT,
  CONSTRAINT owner_transfers_sides CHECK (
    (from_entity_id IS NOT NULL) = (kind IN ('intercompany', 'distribution')) AND (to_entity_id IS NOT NULL) = (kind IN ('intercompany', 'contribution'))
    AND (from_account_id IS NOT NULL) = (from_entity_id IS NOT NULL) AND (to_account_id IS NOT NULL) = (to_entity_id IS NOT NULL)
    AND (treatment IS NOT NULL) = (kind = 'intercompany') AND from_entity_id IS DISTINCT FROM to_entity_id),
  CONSTRAINT owner_transfers_sets CHECK (
    (from_set_id IS NOT NULL) = (kind = 'distribution' OR (kind = 'intercompany' AND treatment = 'equity'))
    AND (to_set_id IS NOT NULL) = (kind = 'contribution' OR (kind = 'intercompany' AND treatment = 'equity'))),
  CONSTRAINT owner_transfers_from_fk FOREIGN KEY (from_entity_id, from_account_id) REFERENCES gl_accounts (entity_id, id),
  CONSTRAINT owner_transfers_to_fk FOREIGN KEY (to_entity_id, to_account_id) REFERENCES gl_accounts (entity_id, id),
  CONSTRAINT owner_transfers_from_set_fk FOREIGN KEY (from_entity_id, from_set_id) REFERENCES owner_ownership_sets (entity_id, id),
  CONSTRAINT owner_transfers_to_set_fk FOREIGN KEY (to_entity_id, to_set_id) REFERENCES owner_ownership_sets (entity_id, id),
  CONSTRAINT owner_transfers_void_all CHECK (
    (voided_on IS NULL AND voided_by IS NULL AND void_reason IS NULL)
    OR (voided_on >= transfer_date AND voided_by IS NOT NULL AND btrim(voided_by) <> '' AND void_reason IS NOT NULL AND btrim(void_reason) <> ''))
);
CREATE INDEX IF NOT EXISTS owner_transfers_from_idx ON owner_transfers (from_entity_id, transfer_date);
CREATE INDEX IF NOT EXISTS owner_transfers_to_idx ON owner_transfers (to_entity_id, transfer_date);

CREATE TABLE IF NOT EXISTS owner_transfer_splits (
  transfer_id UUID NOT NULL REFERENCES owner_transfers(id),
  member_id UUID NOT NULL REFERENCES owner_members(id),
  cents BIGINT NOT NULL CONSTRAINT owner_transfer_splits_cents_check CHECK (cents > 0),
  PRIMARY KEY (transfer_id, member_id)
);

-- W6: what each company's OWN opening balance says about each affiliate.
CREATE TABLE IF NOT EXISTS owner_affiliate_openings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  counterparty_id UUID NOT NULL REFERENCES gl_entities(id),
  due_from_cents BIGINT NOT NULL CONSTRAINT owner_affiliate_openings_from_check CHECK (due_from_cents >= 0 AND due_from_cents <= 100000000000000),
  due_to_cents BIGINT NOT NULL CONSTRAINT owner_affiliate_openings_to_check CHECK (due_to_cents >= 0 AND due_to_cents <= 100000000000000),
  as_of DATE NOT NULL,
  created_by TEXT NOT NULL CONSTRAINT owner_affiliate_openings_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_at TIMESTAMPTZ,
  voided_by TEXT,
  CONSTRAINT owner_affiliate_openings_pair CHECK (entity_id <> counterparty_id AND due_from_cents + due_to_cents > 0),
  CONSTRAINT owner_affiliate_openings_void_all CHECK ((voided_at IS NULL) = (voided_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS owner_affiliate_openings_key ON owner_affiliate_openings (entity_id, counterparty_id) WHERE voided_at IS NULL;

-- ── Percentages and splits ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION owner_current_set(p_entity_id UUID, p_on DATE) RETURNS UUID
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$ SELECT id FROM owner_ownership_sets WHERE entity_id = p_entity_id AND effective_from <= p_on ORDER BY effective_from DESC LIMIT 1 $$;

-- W3: whole cents by share; leftover cents go to the largest remainders, then larger share, then id.
CREATE OR REPLACE FUNCTION owner_split(p_cents BIGINT, p_set_id UUID) RETURNS TABLE (member_id UUID, cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH b AS (
    SELECT s.member_id, s.share_units, pg_catalog.div(p_cents::numeric * s.share_units, 100000000)::bigint AS base,
           pg_catalog.mod(p_cents::numeric * s.share_units, 100000000) AS rem
      FROM owner_ownership_shares s WHERE s.set_id = p_set_id
  ), r AS (
    SELECT b.*, row_number() OVER (ORDER BY b.rem DESC, b.share_units DESC, b.member_id) AS rn, p_cents - sum(b.base) OVER () AS left_over FROM b
  )
  SELECT r.member_id, r.base + CASE WHEN r.rn <= r.left_over THEN 1 ELSE 0 END FROM r
$$;

-- W4: exactly 100%, and no recorded split loses the percentages it was made with.
CREATE OR REPLACE FUNCTION owner_check_ownership(p_entity_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v RECORD;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: change ownership only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  PERFORM 1 FROM gl_entities WHERE id = p_entity_id FOR UPDATE;
  SELECT s.effective_from, (SELECT coalesce(sum(h.share_units), 0) FROM owner_ownership_shares h WHERE h.set_id = s.id) AS units INTO v
    FROM owner_ownership_sets s WHERE s.entity_id = p_entity_id
     AND (SELECT coalesce(sum(h.share_units), 0) FROM owner_ownership_shares h WHERE h.set_id = s.id) <> 100000000 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gl: ownership from % adds up to % percent; it must be exactly 100', v.effective_from, (v.units / 1000000)::numeric(20, 6) USING ERRCODE = 'check_violation';
  END IF;
  SELECT t.transfer_date INTO v FROM owner_transfers t
   WHERE t.voided_on IS NULL
     AND ((t.from_entity_id = p_entity_id AND t.from_set_id IS NOT NULL AND t.from_set_id IS DISTINCT FROM owner_current_set(p_entity_id, t.transfer_date))
       OR (t.to_entity_id = p_entity_id AND t.to_set_id IS NOT NULL AND t.to_set_id IS DISTINCT FROM owner_current_set(p_entity_id, t.transfer_date)))
   ORDER BY t.transfer_date DESC LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gl: a distribution or contribution on % was already split with the current percentages. Void it first, or start the new percentages after that date', v.transfer_date USING ERRCODE = 'check_violation';
  END IF;
END;
$$;
CREATE OR REPLACE FUNCTION owner_ownership_checked() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'owner_ownership_sets' THEN
    PERFORM owner_check_ownership(CASE WHEN TG_OP = 'DELETE' THEN OLD.entity_id ELSE NEW.entity_id END);
  ELSE
    PERFORM owner_check_ownership((SELECT entity_id FROM owner_ownership_sets WHERE id = NEW.set_id));
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS owner_ownership_sets_check ON owner_ownership_sets;
CREATE CONSTRAINT TRIGGER owner_ownership_sets_check AFTER INSERT OR DELETE ON owner_ownership_sets
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION owner_ownership_checked();
DROP TRIGGER IF EXISTS owner_ownership_shares_check ON owner_ownership_shares;
CREATE CONSTRAINT TRIGGER owner_ownership_shares_check AFTER INSERT ON owner_ownership_shares
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION owner_ownership_checked();

-- ── Affiliate positions, from each company's own journal ───────────────────────────────────────
CREATE OR REPLACE FUNCTION owner_affiliate_movements(p_entity_id UUID, p_counterparty_id UUID)
RETURNS TABLE (entity_id UUID, counterparty_id UUID, moved_on DATE, due_from_cents BIGINT, due_to_cents BIGINT, transfer_id UUID)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT o.entity_id, o.counterparty_id, o.as_of, o.due_from_cents, o.due_to_cents, NULL::uuid
    FROM owner_affiliate_openings o
   WHERE o.voided_at IS NULL AND (p_entity_id IS NULL OR o.entity_id = p_entity_id) AND (p_counterparty_id IS NULL OR o.counterparty_id = p_counterparty_id)
  UNION ALL
  SELECT p.entity_id, x.cp, e.entry_date,
         coalesce(sum(l.debit_cents - l.credit_cents) FILTER (WHERE r.role = 'due_from_affiliates'), 0)::bigint,
         coalesce(sum(l.credit_cents - l.debit_cents) FILTER (WHERE r.role = 'due_to_affiliates'), 0)::bigint, t.id
    FROM gl_document_postings p
    JOIN owner_transfers t ON t.id = p.doc_id AND t.kind = 'intercompany' AND t.treatment IN ('loan', 'repayment')
    CROSS JOIN LATERAL (SELECT CASE WHEN p.entity_id = t.from_entity_id THEN t.to_entity_id ELSE t.from_entity_id END AS cp) x
    JOIN gl_journal_entries e ON e.id = p.entry_id
    JOIN gl_journal_lines l ON l.entry_id = e.id
    JOIN gl_account_roles r ON r.entity_id = p.entity_id AND r.account_id = l.account_id AND r.role IN ('due_from_affiliates', 'due_to_affiliates')
   WHERE p.doc_type = 'owner_transfer' AND (p_entity_id IS NULL OR p.entity_id = p_entity_id) AND (p_counterparty_id IS NULL OR x.cp = p_counterparty_id)
   GROUP BY p.entity_id, x.cp, e.entry_date, t.id, p.id
$$;

CREATE OR REPLACE FUNCTION owner_affiliate_positions(p_entity_id UUID, p_as_of DATE)
RETURNS TABLE (entity_id UUID, counterparty_id UUID, due_from_cents BIGINT, due_to_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT m.entity_id, m.counterparty_id, sum(m.due_from_cents)::bigint, sum(m.due_to_cents)::bigint
    FROM owner_affiliate_movements(p_entity_id, NULL) m WHERE m.moved_on <= p_as_of GROUP BY m.entity_id, m.counterparty_id
$$;

-- Each company's due from / due to accounts against its per-affiliate detail (NULL account = not chosen).
CREATE OR REPLACE FUNCTION owner_affiliate_ledger(p_entity_id UUID, p_as_of DATE)
RETURNS TABLE (entity_id UUID, has_accounts BOOLEAN, due_from_ledger BIGINT, due_from_detail BIGINT, due_to_ledger BIGINT, due_to_detail BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT g.id, a.f IS NOT NULL OR a.t IS NOT NULL, gl_account_balance(g.id, a.f, p_as_of), coalesce(d.f, 0)::bigint, -gl_account_balance(g.id, a.t, p_as_of), coalesce(d.t, 0)::bigint
    FROM gl_entities g
    CROSS JOIN LATERAL (SELECT (SELECT account_id FROM gl_account_roles r WHERE r.entity_id = g.id AND r.role = 'due_from_affiliates') AS f,
                               (SELECT account_id FROM gl_account_roles r WHERE r.entity_id = g.id AND r.role = 'due_to_affiliates') AS t) a
    CROSS JOIN LATERAL (SELECT sum(q.due_from_cents) AS f, sum(q.due_to_cents) AS t FROM owner_affiliate_positions(g.id, p_as_of) q) d
   WHERE p_entity_id IS NULL OR g.id = p_entity_id
$$;

-- W5: neither side of a pair ever shows a negative due from or due to.
CREATE OR REPLACE FUNCTION owner_assert_pair(p_a UUID, p_b UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v RECORD;
BEGIN
  PERFORM 1 FROM gl_entities WHERE id IN (p_a, p_b) ORDER BY id FOR UPDATE;
  SELECT q.e, q.cp, q.moved_on, LEAST(q.f, q.t) AS low, q.f < 0 AS is_from INTO v FROM (
    SELECT m.entity_id AS e, m.counterparty_id AS cp, m.moved_on,
           (sum(sum(m.due_from_cents)) OVER w)::bigint AS f, (sum(sum(m.due_to_cents)) OVER w)::bigint AS t
      FROM (SELECT * FROM owner_affiliate_movements(p_a, p_b) UNION ALL SELECT * FROM owner_affiliate_movements(p_b, p_a)) m
     GROUP BY m.entity_id, m.counterparty_id, m.moved_on WINDOW w AS (PARTITION BY m.entity_id, m.counterparty_id ORDER BY m.moved_on)) q
   WHERE q.f < 0 OR q.t < 0 ORDER BY q.moved_on, q.e LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gl: on % this repays % more than the books of % show % %. Record the extra as a new loan, or enter the opening affiliate balances first',
      v.moved_on, deposit_usd(-v.low), (SELECT name FROM gl_entities WHERE id = v.e), CASE WHEN v.is_from THEN 'due from' ELSE 'due to' END, (SELECT name FROM gl_entities WHERE id = v.cp) USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- ── Lines and verification ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION owner_transfer_lines(p_id UUID, p_side TEXT) RETURNS TABLE (line_no INTEGER, account_id UUID, debit_cents BIGINT, credit_cents BIGINT, memo TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  t owner_transfers%ROWTYPE;
  v_equity BOOLEAN;
  v_acct UUID;
  v_n INTEGER;
BEGIN
  SELECT * INTO t FROM owner_transfers WHERE id = p_id;
  v_equity := t.kind <> 'intercompany' OR t.treatment = 'equity';
  SELECT count(*) INTO v_n FROM owner_transfer_splits s WHERE s.transfer_id = p_id;
  IF p_side = 'from' AND t.from_entity_id IS NOT NULL THEN
    v_acct := gl_role_account(t.from_entity_id, CASE WHEN v_equity THEN 'member_distributions' WHEN t.treatment = 'loan' THEN 'due_from_affiliates' ELSE 'due_to_affiliates' END);
    IF v_equity THEN
      RETURN QUERY SELECT row_number() OVER (ORDER BY s.member_id)::int, v_acct, s.cents, 0::bigint, 'Distribution: ' || m.name
        FROM owner_transfer_splits s JOIN owner_members m ON m.id = s.member_id WHERE s.transfer_id = p_id;
      RETURN QUERY SELECT v_n + 1, t.from_account_id, 0::bigint, t.cents, NULL::text;
    ELSE
      RETURN QUERY SELECT 1, v_acct, t.cents, 0::bigint, (SELECT name FROM gl_entities WHERE id = t.to_entity_id);
      RETURN QUERY SELECT 2, t.from_account_id, 0::bigint, t.cents, NULL::text;
    END IF;
  ELSIF p_side = 'to' AND t.to_entity_id IS NOT NULL THEN
    v_acct := gl_role_account(t.to_entity_id, CASE WHEN v_equity THEN 'member_contributions' WHEN t.treatment = 'loan' THEN 'due_to_affiliates' ELSE 'due_from_affiliates' END);
    RETURN QUERY SELECT 1, t.to_account_id, t.cents, 0::bigint, NULL::text;
    IF v_equity THEN
      RETURN QUERY SELECT 1 + row_number() OVER (ORDER BY s.member_id)::int, v_acct, 0::bigint, s.cents, 'Contribution: ' || m.name
        FROM owner_transfer_splits s JOIN owner_members m ON m.id = s.member_id WHERE s.transfer_id = p_id;
    ELSE
      RETURN QUERY SELECT 2, v_acct, 0::bigint, t.cents, (SELECT name FROM gl_entities WHERE id = t.from_entity_id);
    END IF;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION gl_verify_doc_owner_transfer(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  p gl_document_postings%ROWTYPE;
  e gl_journal_entries%ROWTYPE;
  t owner_transfers%ROWTYPE;
  v_void BOOLEAN;
  v_side TEXT;
BEGIN
  SELECT * INTO p FROM gl_document_postings WHERE id = p_posting_id;
  SELECT * INTO e FROM gl_journal_entries WHERE id = p.entry_id;
  SELECT * INTO t FROM owner_transfers WHERE id = p.doc_id;
  v_void := p.reverses_posting_id IS NOT NULL;
  v_side := CASE p.event WHEN 'post_from' THEN 'from' WHEN 'void_from' THEN 'from' WHEN 'post_to' THEN 'to' WHEN 'void_to' THEN 'to' END;
  IF t.id IS NULL OR v_side IS NULL OR (p.event LIKE 'void%') <> v_void
     OR p.entity_id IS DISTINCT FROM (CASE v_side WHEN 'from' THEN t.from_entity_id ELSE t.to_entity_id END) THEN
    RAISE EXCEPTION 'gl: this posting does not belong to a transfer record of its company' USING ERRCODE = 'check_violation';
  END IF;
  IF v_void AND (SELECT event FROM gl_document_postings WHERE id = p.reverses_posting_id) <> 'post_' || v_side THEN
    RAISE EXCEPTION 'gl: a transfer''s void reverses its own side' USING ERRCODE = 'check_violation';
  END IF;
  IF e.entry_date IS DISTINCT FROM (CASE WHEN v_void THEN t.voided_on ELSE t.transfer_date END) THEN
    RAISE EXCEPTION 'gl: the transfer entry is dated %, its record %', e.entry_date, CASE WHEN v_void THEN t.voided_on ELSE t.transfer_date END USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    (SELECT x.line_no, x.account_id, CASE WHEN v_void THEN x.credit_cents ELSE x.debit_cents END, CASE WHEN v_void THEN x.debit_cents ELSE x.credit_cents END FROM owner_transfer_lines(t.id, v_side) x
     EXCEPT SELECT l.line_no, l.account_id, l.debit_cents, l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = e.id)
    UNION ALL
    (SELECT l.line_no, l.account_id, l.debit_cents, l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = e.id
     EXCEPT SELECT x.line_no, x.account_id, CASE WHEN v_void THEN x.credit_cents ELSE x.debit_cents END, CASE WHEN v_void THEN x.debit_cents ELSE x.credit_cents END FROM owner_transfer_lines(t.id, v_side) x)
  ) THEN
    RAISE EXCEPTION 'gl: the transfer entry does not match its record (% %)', t.kind, deposit_usd(t.cents) USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION owner_check_transfer(p_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  t owner_transfers%ROWTYPE;
  v_side TEXT;
  v_entity UUID;
  v_acct UUID;
  v_set UUID;
  v_sum BIGINT;
BEGIN
  SELECT * INTO t FROM owner_transfers WHERE id = p_id;
  IF NOT FOUND THEN RETURN; END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record transfers only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  PERFORM 1 FROM gl_entities WHERE id IN (t.from_entity_id, t.to_entity_id) ORDER BY id FOR UPDATE;
  FOREACH v_side IN ARRAY ARRAY['from', 'to'] LOOP
    v_entity := CASE v_side WHEN 'from' THEN t.from_entity_id ELSE t.to_entity_id END;
    v_acct := CASE v_side WHEN 'from' THEN t.from_account_id ELSE t.to_account_id END;
    v_set := CASE v_side WHEN 'from' THEN t.from_set_id ELSE t.to_set_id END;
    CONTINUE WHEN v_entity IS NULL;
    -- W1: both companies' entries, or neither.
    IF NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'owner_transfer' AND doc_id = t.id AND event = 'post_' || v_side)
       OR (t.voided_on IS NOT NULL) <> EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'owner_transfer' AND doc_id = t.id AND event = 'void_' || v_side) THEN
      RAISE EXCEPTION 'gl: a transfer posts in every company it touches, or in none' USING ERRCODE = 'check_violation';
    END IF;
    CONTINUE WHEN t.voided_on IS NOT NULL;
    IF (SELECT ledger_start_date FROM gl_entities WHERE id = v_entity) IS NULL THEN
      RAISE EXCEPTION 'gl: post the opening balance of % first', (SELECT name FROM gl_entities WHERE id = v_entity) USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT account_type FROM gl_accounts WHERE id = v_acct) <> 'asset'
       OR EXISTS (SELECT 1 FROM gl_account_roles WHERE entity_id = v_entity AND account_id = v_acct)
       OR EXISTS (SELECT 1 FROM gl_ar_accounts WHERE entity_id = v_entity AND account_id = v_acct AND (role = 'ar' OR (role = 'undeposited_funds' AND v_side = 'from')))
       OR EXISTS (SELECT 1 FROM gl_accounts WHERE id = v_acct AND qb_account_type = 'AR') THEN
      RAISE EXCEPTION 'gl: choose the bank account of % the money moved through', (SELECT name FROM gl_entities WHERE id = v_entity) USING ERRCODE = 'check_violation';
    END IF;
    IF v_set IS NOT NULL AND v_set IS DISTINCT FROM owner_current_set(v_entity, t.transfer_date) THEN
      RAISE EXCEPTION 'gl: the split does not use the ownership of % in effect on %', (SELECT name FROM gl_entities WHERE id = v_entity), t.transfer_date USING ERRCODE = 'check_violation';
    END IF;
    IF v_set IS NOT NULL AND t.split_reason IS NULL AND EXISTS (
      (SELECT x.member_id, x.cents FROM owner_split(t.cents, v_set) x WHERE x.cents > 0 EXCEPT SELECT s.member_id, s.cents FROM owner_transfer_splits s WHERE s.transfer_id = t.id)
      UNION ALL
      (SELECT s.member_id, s.cents FROM owner_transfer_splits s WHERE s.transfer_id = t.id EXCEPT SELECT x.member_id, x.cents FROM owner_split(t.cents, v_set) x)) THEN
      RAISE EXCEPTION 'gl: this split differs from the ownership percentages of %. Say why to record it', (SELECT name FROM gl_entities WHERE id = v_entity) USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  SELECT coalesce(sum(cents), 0) INTO v_sum FROM owner_transfer_splits WHERE transfer_id = t.id;
  IF v_sum <> (CASE WHEN t.from_set_id IS NULL AND t.to_set_id IS NULL THEN 0 ELSE t.cents END) THEN
    RAISE EXCEPTION 'gl: the member amounts add up to %, not %', deposit_usd(v_sum), deposit_usd(t.cents) USING ERRCODE = 'check_violation';
  END IF;
  IF t.treatment IN ('loan', 'repayment') THEN
    PERFORM owner_assert_pair(t.from_entity_id, t.to_entity_id);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION owner_check_openings(p_entity_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
  v_list RECORD;
  v_led RECORD;
  v_cp UUID;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record affiliate balances only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = p_entity_id;
  SELECT count(*) AS n, coalesce(sum(due_from_cents), 0)::bigint AS f, coalesce(sum(due_to_cents), 0)::bigint AS t,
         coalesce(bool_and(as_of = v_start - 1), true) AS dated INTO v_list
    FROM owner_affiliate_openings WHERE entity_id = p_entity_id AND voided_at IS NULL;
  IF v_list.n > 0 THEN
    IF NOT v_list.dated THEN
      RAISE EXCEPTION 'gl: opening affiliate balances are dated the day before the ledger start' USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO v_led FROM (
      SELECT coalesce(sum(l.debit_cents - l.credit_cents) FILTER (WHERE r.role = 'due_from_affiliates'), 0)::bigint AS f,
             coalesce(sum(l.credit_cents - l.debit_cents) FILTER (WHERE r.role = 'due_to_affiliates'), 0)::bigint AS t
        FROM gl_journal_entries o JOIN gl_journal_lines l ON l.entry_id = o.id JOIN gl_account_roles r ON r.entity_id = o.entity_id AND r.account_id = l.account_id
       WHERE o.entity_id = p_entity_id AND o.source = 'opening_balance' AND NOT EXISTS (SELECT 1 FROM gl_journal_entries x WHERE x.reverses_entry_id = o.id)) z;
    IF v_list.f <> v_led.f OR v_list.t <> v_led.t THEN
      RAISE EXCEPTION 'gl: the affiliate list shows % due from and % due to, but the opening balance holds % and %', deposit_usd(v_list.f), deposit_usd(v_list.t), deposit_usd(v_led.f), deposit_usd(v_led.t) USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  FOR v_cp IN SELECT DISTINCT m.counterparty_id FROM owner_affiliate_movements(p_entity_id, NULL) m ORDER BY 1 LOOP
    PERFORM owner_assert_pair(p_entity_id, v_cp);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION owner_funds_checked() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'owner_transfers' THEN
    PERFORM owner_check_transfer(NEW.id);
  ELSIF TG_TABLE_NAME = 'owner_transfer_splits' THEN
    PERFORM owner_check_transfer(NEW.transfer_id);
  ELSE
    PERFORM owner_check_openings(NEW.entity_id);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS owner_transfers_check ON owner_transfers;
CREATE CONSTRAINT TRIGGER owner_transfers_check AFTER INSERT OR UPDATE ON owner_transfers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION owner_funds_checked();
DROP TRIGGER IF EXISTS owner_transfer_splits_check ON owner_transfer_splits;
CREATE CONSTRAINT TRIGGER owner_transfer_splits_check AFTER INSERT ON owner_transfer_splits
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION owner_funds_checked();
DROP TRIGGER IF EXISTS owner_affiliate_openings_check ON owner_affiliate_openings;
CREATE CONSTRAINT TRIGGER owner_affiliate_openings_check AFTER INSERT OR UPDATE ON owner_affiliate_openings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION owner_funds_checked();

-- Records are immutable: only a void may be written, once.
CREATE OR REPLACE FUNCTION owner_funds_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_free TEXT[] := ARRAY['voided_on', 'voided_at', 'voided_by', 'void_reason'];
BEGIN
  IF TG_TABLE_NAME IN ('owner_ownership_sets', 'owner_ownership_shares', 'owner_transfer_splits') THEN
    IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'owner_ownership_sets' THEN
      RETURN OLD;  -- the foreign key refuses a set any transfer used; the deferred check covers the rest
    END IF;
    IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'owner_ownership_shares' THEN
      IF NOT EXISTS (SELECT 1 FROM owner_ownership_sets WHERE id = (to_jsonb(OLD) OPERATOR(pg_catalog.->>) 'set_id'::text)::uuid) THEN
        RETURN OLD;  -- removed with its set
      END IF;
    END IF;
    RAISE EXCEPTION 'gl: ownership percentages and member splits cannot be edited; enter a new set, or void the transfer' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: this record cannot be deleted; void it' USING ERRCODE = 'restrict_violation';
  END IF;
  -- Wait for anyone signing a month-end close of either company (an UPDATE alone would not).
  IF TG_TABLE_NAME = 'owner_transfers' THEN
    PERFORM 1 FROM gl_entities WHERE id IN (OLD.from_entity_id, OLD.to_entity_id) ORDER BY id FOR SHARE;
  ELSE
    PERFORM 1 FROM gl_entities WHERE id IN (OLD.entity_id, OLD.counterparty_id) ORDER BY id FOR SHARE;
    IF EXISTS (SELECT 1 FROM gl_periods WHERE entity_id IN (OLD.entity_id, OLD.counterparty_id) AND status = 'locked') THEN
      RAISE EXCEPTION 'gl: a month of % or % is locked, so the opening balance between them stays', (SELECT name FROM gl_entities WHERE id = OLD.entity_id), (SELECT name FROM gl_entities WHERE id = OLD.counterparty_id) USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF (to_jsonb(NEW) OPERATOR(pg_catalog.-) v_free) IS DISTINCT FROM (to_jsonb(OLD) OPERATOR(pg_catalog.-) v_free)
     OR (to_jsonb(OLD) OPERATOR(pg_catalog.->>) 'voided_by'::text) IS NOT NULL THEN
    RAISE EXCEPTION 'gl: this record cannot change once posted; void it and record it again' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['owner_ownership_sets', 'owner_ownership_shares', 'owner_transfers', 'owner_transfer_splits', 'owner_affiliate_openings'] LOOP
    EXECUTE 'DROP TRIGGER IF EXISTS ' || t || '_immutable ON ' || t;
    EXECUTE 'CREATE TRIGGER ' || t || '_immutable BEFORE UPDATE OR DELETE ON ' || t || ' FOR EACH ROW EXECUTE FUNCTION owner_funds_guard()';
    EXECUTE 'DROP TRIGGER IF EXISTS ' || t || '_no_truncate ON ' || t;
    EXECUTE 'CREATE TRIGGER ' || t || '_no_truncate BEFORE TRUNCATE ON ' || t || ' FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate()';
  END LOOP;
END $$;

-- S4 / W6: while a list explains the opening balance, that opening balance stays.
CREATE OR REPLACE FUNCTION deposit_guard_opening_entry() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.source = 'reversal' AND (SELECT source FROM gl_journal_entries WHERE id = NEW.reverses_entry_id) = 'opening_balance' THEN
    PERFORM 1 FROM gl_entities WHERE id = NEW.entity_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM deposit_events WHERE entity_id = NEW.entity_id AND kind = 'opening' AND voided_on IS NULL) THEN
      RAISE EXCEPTION 'gl: void the opening deposit list first; it is matched to this opening balance' USING ERRCODE = 'restrict_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM owner_affiliate_openings WHERE entity_id = NEW.entity_id AND voided_at IS NULL) THEN
      RAISE EXCEPTION 'gl: clear the opening affiliate balances first; they are matched to this opening balance' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_journal_entries_deposit_opening_guard ON gl_journal_entries;
CREATE TRIGGER gl_journal_entries_deposit_opening_guard BEFORE INSERT ON gl_journal_entries FOR EACH ROW EXECUTE FUNCTION deposit_guard_opening_entry();

-- ── Write path ─────────────────────────────────────────────────────────────────────────────────
-- p_shares: [{member_id, share_units}].
CREATE OR REPLACE FUNCTION owner_set_ownership(p_entity_id UUID, p_effective_from DATE, p_shares JSONB, p_by TEXT) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF jsonb_typeof(p_shares) IS DISTINCT FROM 'array' OR jsonb_array_length(p_shares) = 0 THEN
    RAISE EXCEPTION 'gl: list at least one member' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM gl_entities WHERE id = p_entity_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM owner_ownership_sets WHERE entity_id = p_entity_id AND effective_from = p_effective_from) THEN
    RAISE EXCEPTION 'gl: percentages starting % already exist; remove them first', p_effective_from USING ERRCODE = 'unique_violation';
  END IF;
  SET CONSTRAINTS owner_ownership_sets_check, owner_ownership_shares_check DEFERRED;
  INSERT INTO owner_ownership_sets (entity_id, effective_from, created_by) VALUES (p_entity_id, p_effective_from, p_by) RETURNING id INTO v_id;
  INSERT INTO owner_ownership_shares (set_id, member_id, share_units)
    SELECT v_id, (r.value OPERATOR(pg_catalog.->>) 'member_id'::text)::uuid, (r.value OPERATOR(pg_catalog.->>) 'share_units'::text)::bigint FROM jsonb_array_elements(p_shares) r;
  SET CONSTRAINTS owner_ownership_sets_check, owner_ownership_shares_check IMMEDIATE;
  SET CONSTRAINTS owner_ownership_sets_check, owner_ownership_shares_check DEFERRED;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION owner_remove_ownership(p_set_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entity UUID;
BEGIN
  SELECT entity_id INTO v_entity FROM owner_ownership_sets WHERE id = p_set_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: those percentages were not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM 1 FROM gl_entities WHERE id = v_entity FOR UPDATE;
  IF EXISTS (SELECT 1 FROM owner_transfers WHERE from_set_id = p_set_id OR to_set_id = p_set_id) THEN
    RAISE EXCEPTION 'gl: a distribution or contribution used these percentages; they stay on record' USING ERRCODE = 'restrict_violation';
  END IF;
  DELETE FROM owner_ownership_sets WHERE id = p_set_id;
END;
$$;

-- Records one transfer and posts every side. p_splits: NULL for the ownership split, or
-- [{member_id, cents}] with p_split_reason. p_id is the caller's request id (safe to resend).
CREATE OR REPLACE FUNCTION owner_record_transfer(
  p_id UUID, p_kind TEXT, p_treatment TEXT, p_from_entity_id UUID, p_from_account_id UUID, p_to_entity_id UUID, p_to_account_id UUID,
  p_date DATE, p_cents BIGINT, p_reference TEXT, p_memo TEXT, p_splits JSONB, p_split_reason TEXT, p_by TEXT
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  t owner_transfers%ROWTYPE;
  v_equity BOOLEAN := p_kind IN ('distribution', 'contribution') OR p_treatment = 'equity';
  v_from_set UUID;
  v_to_set UUID;
  v_side TEXT;
  v_entity UUID;
  v_memo TEXT;
  v_custom BOOLEAN := p_splits IS NOT NULL AND jsonb_typeof(p_splits) <> 'null';
BEGIN
  PERFORM 1 FROM gl_entities WHERE id IN (p_from_entity_id, p_to_entity_id) ORDER BY id FOR UPDATE;
  SELECT * INTO t FROM owner_transfers WHERE id = p_id;
  IF FOUND THEN
    IF t.kind = p_kind AND t.treatment IS NOT DISTINCT FROM p_treatment AND t.from_entity_id IS NOT DISTINCT FROM p_from_entity_id
       AND t.to_entity_id IS NOT DISTINCT FROM p_to_entity_id AND t.transfer_date = p_date AND t.cents = p_cents
       AND t.from_account_id IS NOT DISTINCT FROM p_from_account_id AND t.to_account_id IS NOT DISTINCT FROM p_to_account_id
       AND t.voided_on IS NULL AND t.split_reason IS NOT DISTINCT FROM NULLIF(btrim(p_split_reason), '')
       AND (NOT v_custom OR NOT EXISTS (
         (SELECT s.member_id, s.cents FROM owner_transfer_splits s WHERE s.transfer_id = p_id
          EXCEPT ALL SELECT (r.value OPERATOR(pg_catalog.->>) 'member_id'::text)::uuid, (r.value OPERATOR(pg_catalog.->>) 'cents'::text)::bigint FROM jsonb_array_elements(p_splits) r)
         UNION ALL
         (SELECT (r.value OPERATOR(pg_catalog.->>) 'member_id'::text)::uuid, (r.value OPERATOR(pg_catalog.->>) 'cents'::text)::bigint FROM jsonb_array_elements(p_splits) r WHERE (r.value OPERATOR(pg_catalog.->>) 'cents'::text)::bigint <> 0
          EXCEPT ALL SELECT s.member_id, s.cents FROM owner_transfer_splits s WHERE s.transfer_id = p_id))) THEN
      RETURN p_id;
    END IF;
    RAISE EXCEPTION 'gl: that request was already used for a different transfer' USING ERRCODE = 'unique_violation';
  END IF;
  IF p_kind = 'intercompany' AND p_from_entity_id = p_to_entity_id THEN
    RAISE EXCEPTION 'gl: choose two different companies' USING ERRCODE = 'check_violation';
  END IF;
  IF v_equity THEN
    IF p_from_entity_id IS NOT NULL THEN
      v_from_set := owner_current_set(p_from_entity_id, p_date);
    END IF;
    IF p_to_entity_id IS NOT NULL THEN
      v_to_set := owner_current_set(p_to_entity_id, p_date);
    END IF;
    IF (p_from_entity_id IS NOT NULL AND v_from_set IS NULL) OR (p_to_entity_id IS NOT NULL AND v_to_set IS NULL) THEN
      RAISE EXCEPTION 'gl: enter the ownership percentages of % in effect on % first',
        (SELECT name FROM gl_entities WHERE id = CASE WHEN p_from_entity_id IS NOT NULL AND v_from_set IS NULL THEN p_from_entity_id ELSE p_to_entity_id END), p_date USING ERRCODE = 'check_violation';
    END IF;
  ELSIF v_custom THEN
    RAISE EXCEPTION 'gl: a loan or repayment between companies is not split by member' USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS owner_transfers_check, owner_transfer_splits_check DEFERRED;
  INSERT INTO owner_transfers (id, kind, treatment, from_entity_id, from_account_id, from_set_id, to_entity_id, to_account_id, to_set_id,
                               transfer_date, cents, reference, memo, split_reason, created_by)
    VALUES (p_id, p_kind, p_treatment, p_from_entity_id, p_from_account_id, v_from_set, p_to_entity_id, p_to_account_id, v_to_set,
            p_date, p_cents, NULLIF(btrim(p_reference), ''), NULLIF(btrim(p_memo), ''), NULLIF(btrim(p_split_reason), ''), p_by);
  IF v_equity THEN
    IF v_custom THEN
      INSERT INTO owner_transfer_splits (transfer_id, member_id, cents)
        SELECT p_id, (r.value OPERATOR(pg_catalog.->>) 'member_id'::text)::uuid, (r.value OPERATOR(pg_catalog.->>) 'cents'::text)::bigint
          FROM jsonb_array_elements(p_splits) r WHERE (r.value OPERATOR(pg_catalog.->>) 'cents'::text)::bigint <> 0;
    ELSE
      INSERT INTO owner_transfer_splits (transfer_id, member_id, cents)
        SELECT p_id, x.member_id, x.cents FROM owner_split(p_cents, coalesce(v_from_set, v_to_set)) x WHERE x.cents > 0;
    END IF;
    -- Checked before posting so the message is about the split, not an unbalanced entry.
    IF (SELECT coalesce(sum(cents), 0) FROM owner_transfer_splits WHERE transfer_id = p_id) <> p_cents THEN
      RAISE EXCEPTION 'gl: the member amounts add up to %, not %', deposit_usd((SELECT coalesce(sum(cents), 0)::bigint FROM owner_transfer_splits WHERE transfer_id = p_id)), deposit_usd(p_cents) USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  FOREACH v_side IN ARRAY ARRAY['from', 'to'] LOOP
    v_entity := CASE v_side WHEN 'from' THEN p_from_entity_id ELSE p_to_entity_id END;
    CONTINUE WHEN v_entity IS NULL;
    v_memo := CASE WHEN p_kind = 'distribution' THEN 'Distribution to members' WHEN p_kind = 'contribution' THEN 'Contribution from members'
      WHEN v_side = 'from' THEN 'Transfer to ' || (SELECT name FROM gl_entities WHERE id = p_to_entity_id) || ' (' || p_treatment || ')'
      ELSE 'Transfer from ' || (SELECT name FROM gl_entities WHERE id = p_from_entity_id) || ' (' || p_treatment || ')' END
      || coalesce(' ' || NULLIF(btrim(p_reference), ''), '') || coalesce(': ' || NULLIF(btrim(p_memo), ''), '');
    PERFORM gl_post_document(v_entity, p_date, v_memo, 'owner_transfer', p_id, 'post_' || v_side, p_by,
      (SELECT jsonb_agg(jsonb_build_object('account_id', x.account_id, 'debit_cents', x.debit_cents, 'credit_cents', x.credit_cents, 'memo', x.memo) ORDER BY x.line_no)
         FROM owner_transfer_lines(p_id, v_side) x));
  END LOOP;
  SET CONSTRAINTS owner_transfers_check, owner_transfer_splits_check, gl_document_postings_verify IMMEDIATE;
  SET CONSTRAINTS owner_transfers_check, owner_transfer_splits_check, gl_document_postings_verify DEFERRED;
  RETURN p_id;
END;
$$;

CREATE OR REPLACE FUNCTION owner_void_transfer(p_id UUID, p_void_date DATE, p_reason TEXT, p_by TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  t owner_transfers%ROWTYPE;
BEGIN
  SELECT * INTO t FROM owner_transfers WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: transfer not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM 1 FROM gl_entities WHERE id IN (t.from_entity_id, t.to_entity_id) ORDER BY id FOR UPDATE;
  SELECT * INTO t FROM owner_transfers WHERE id = p_id;
  IF t.voided_on IS NOT NULL THEN
    RAISE EXCEPTION 'gl: this transfer is already void' USING ERRCODE = 'unique_violation';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'gl: say why this is being voided' USING ERRCODE = 'check_violation';
  END IF;
  IF p_void_date IS NULL OR p_void_date < t.transfer_date OR p_void_date > gl_today() THEN
    RAISE EXCEPTION 'gl: a void is dated from % to today, not %', t.transfer_date, p_void_date USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS owner_transfers_check, owner_transfer_splits_check DEFERRED;
  UPDATE owner_transfers SET voided_on = p_void_date, voided_by = p_by, void_reason = btrim(p_reason) WHERE id = p_id;
  IF t.from_entity_id IS NOT NULL THEN
    PERFORM gl_void_document('owner_transfer', p_id, 'post_from', 'void_from', p_void_date, 'Voided transfer: ' || btrim(p_reason), p_by);
  END IF;
  IF t.to_entity_id IS NOT NULL THEN
    PERFORM gl_void_document('owner_transfer', p_id, 'post_to', 'void_to', p_void_date, 'Voided transfer: ' || btrim(p_reason), p_by);
  END IF;
  SET CONSTRAINTS owner_transfers_check, owner_transfer_splits_check, gl_document_postings_verify IMMEDIATE;
  SET CONSTRAINTS owner_transfers_check, owner_transfer_splits_check, gl_document_postings_verify DEFERRED;
END;
$$;

-- Replaces a company's opening affiliate list. p_rows: [{counterparty_id, due_from_cents, due_to_cents}]; [] clears it.
CREATE OR REPLACE FUNCTION owner_set_affiliate_openings(p_entity_id UUID, p_rows JSONB, p_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
  v_n INTEGER;
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'gl: the affiliate list must be an array' USING ERRCODE = 'check_violation';
  END IF;
  -- Every company the check may lock, in one order.
  PERFORM 1 FROM gl_entities WHERE id = p_entity_id
     OR id IN (SELECT m.counterparty_id FROM owner_affiliate_movements(p_entity_id, NULL) m)
     OR id IN (SELECT (r.value OPERATOR(pg_catalog.->>) 'counterparty_id'::text)::uuid FROM jsonb_array_elements(p_rows) r) ORDER BY id FOR UPDATE;
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = p_entity_id;
  IF v_start IS NULL THEN
    RAISE EXCEPTION 'gl: post this company''s opening balance first' USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS owner_affiliate_openings_check DEFERRED;
  UPDATE owner_affiliate_openings SET voided_at = now(), voided_by = p_by WHERE entity_id = p_entity_id AND voided_at IS NULL;
  INSERT INTO owner_affiliate_openings (entity_id, counterparty_id, due_from_cents, due_to_cents, as_of, created_by)
    SELECT p_entity_id, (r.value OPERATOR(pg_catalog.->>) 'counterparty_id'::text)::uuid, coalesce((r.value OPERATOR(pg_catalog.->>) 'due_from_cents'::text)::bigint, 0),
           coalesce((r.value OPERATOR(pg_catalog.->>) 'due_to_cents'::text)::bigint, 0), v_start - 1, p_by FROM jsonb_array_elements(p_rows) r;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  SET CONSTRAINTS owner_affiliate_openings_check IMMEDIATE;
  SET CONSTRAINTS owner_affiliate_openings_check DEFERRED;
  RETURN v_n;
END;
$$;

-- ── Capital reports ────────────────────────────────────────────────────────────────────────────
-- Per company, member and year; a void counts in the year it is dated, as in the ledger.
CREATE OR REPLACE FUNCTION owner_capital_activity(p_from_year INTEGER, p_to_year INTEGER)
RETURNS TABLE (entity_id UUID, member_id UUID, year INTEGER, contributions_cents BIGINT, distributions_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT m.e, m.member_id, m.y, sum(m.c)::bigint, sum(m.d)::bigint FROM (
    SELECT t.from_entity_id AS e, s.member_id, EXTRACT(YEAR FROM t.transfer_date)::int AS y, 0::bigint AS c, s.cents AS d FROM owner_transfers t JOIN owner_transfer_splits s ON s.transfer_id = t.id WHERE t.from_entity_id IS NOT NULL
    UNION ALL
    SELECT t.from_entity_id, s.member_id, EXTRACT(YEAR FROM t.voided_on)::int, 0, -s.cents FROM owner_transfers t JOIN owner_transfer_splits s ON s.transfer_id = t.id WHERE t.from_entity_id IS NOT NULL AND t.voided_on IS NOT NULL
    UNION ALL
    SELECT t.to_entity_id, s.member_id, EXTRACT(YEAR FROM t.transfer_date)::int, s.cents, 0 FROM owner_transfers t JOIN owner_transfer_splits s ON s.transfer_id = t.id WHERE t.to_entity_id IS NOT NULL
    UNION ALL
    SELECT t.to_entity_id, s.member_id, EXTRACT(YEAR FROM t.voided_on)::int, -s.cents, 0 FROM owner_transfers t JOIN owner_transfer_splits s ON s.transfer_id = t.id WHERE t.to_entity_id IS NOT NULL AND t.voided_on IS NOT NULL
  ) m WHERE m.y BETWEEN p_from_year AND p_to_year GROUP BY 1, 2, 3
$$;

-- The same years straight from the equity accounts (opening balances left out): what the member report must
-- add up to. When one account serves both roles, only the net can be compared (same_account).
CREATE OR REPLACE FUNCTION owner_capital_ledger(p_from_year INTEGER, p_to_year INTEGER)
RETURNS TABLE (entity_id UUID, year INTEGER, contributions_cents BIGINT, distributions_cents BIGINT, same_account BOOLEAN)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT e.entity_id, EXTRACT(YEAR FROM e.entry_date)::int,
         coalesce(sum(l.credit_cents - l.debit_cents) FILTER (WHERE l.account_id = a.c), 0)::bigint,
         coalesce(sum(l.debit_cents - l.credit_cents) FILTER (WHERE l.account_id = a.d AND a.d IS DISTINCT FROM a.c), 0)::bigint,
         coalesce(a.c = a.d, false)
    FROM (SELECT r.entity_id, (pg_catalog.array_agg(r.account_id) FILTER (WHERE r.role = 'member_contributions'))[1] AS c,
                 (pg_catalog.array_agg(r.account_id) FILTER (WHERE r.role = 'member_distributions'))[1] AS d
            FROM gl_account_roles r WHERE r.role IN ('member_contributions', 'member_distributions') GROUP BY r.entity_id) a
    JOIN gl_journal_entries e ON e.entity_id = a.entity_id
    JOIN gl_journal_lines l ON l.entry_id = e.id AND l.account_id IN (a.c, a.d)
   WHERE e.source <> 'opening_balance'
     AND NOT EXISTS (SELECT 1 FROM gl_journal_entries o WHERE o.id = e.reverses_entry_id AND o.source = 'opening_balance')
     AND e.entry_date BETWEEN pg_catalog.make_date(p_from_year, 1, 1) AND pg_catalog.make_date(p_to_year, 12, 31)
   GROUP BY 1, 2, 5
$$;

-- ══ Month-end close contract ═══════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION close_check_deposits(p_entity_id UUID, p_month_end DATE) RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
  v_billed INTEGER;
  v_stated INTEGER;
  v_n INTEGER;
  v RECORD;
BEGIN
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = p_entity_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::bigint, 'This company was not found in Books.'::text; RETURN;
  END IF;
  IF deposit_account(p_entity_id) IS NULL THEN
    SELECT count(*) INTO v_billed FROM charges c WHERE c.type = 'security_deposit' AND c.voided_at IS NULL AND c.amount > 0 AND c.charge_date <= p_month_end AND gl_lease_entity(c.lease_id) = p_entity_id;
    SELECT count(*) INTO v_stated FROM leases l WHERE gl_lease_entity(l.id) = p_entity_id AND coalesce((to_jsonb(l) OPERATOR(pg_catalog.->>) 'security_deposit'::text)::numeric, 0) > 0;
    IF v_billed + v_stated > 0 THEN
      RETURN QUERY SELECT false, NULL::bigint, format('Choose the security deposits account under Security deposits: %s lease(s) state a deposit and %s deposit charge(s) were billed.', v_stated, v_billed); RETURN;
    END IF;
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'This company holds no security deposits: no lease states one, none was billed and no deposits account is chosen.'::text; RETURN;
  END IF;
  SELECT * INTO v FROM deposit_tieout(p_entity_id, p_month_end);
  IF v.difference_cents <> 0 THEN
    RETURN QUERY SELECT false, v.difference_cents, format('The deposits account shows %s but the leases add up to %s; %s', deposit_usd(v.ledger_cents), deposit_usd(v.register_cents),
      CASE WHEN EXISTS (SELECT 1 FROM deposit_events d WHERE d.entity_id = p_entity_id AND d.kind = 'opening' AND d.voided_on IS NULL)
                OR coalesce(deposit_opening_ledger(p_entity_id), 0) = 0 THEN 'reverse the hand-made entries in that account and record them per lease.' ELSE 'enter the opening deposit list per lease.' END); RETURN;
  END IF;
  SELECT count(*) INTO v_n FROM charges c
   WHERE c.type = 'security_deposit' AND c.voided_at IS NULL AND c.amount > 0 AND c.charge_date <= p_month_end AND (v_start IS NULL OR c.charge_date >= v_start)
     AND gl_lease_entity(c.lease_id) = p_entity_id AND NOT gl_ar_held('charge', c.id);
  SELECT v_n + count(*) INTO v_n FROM deposit_unposted_reversals(p_entity_id, NULL) x WHERE x.on_date <= p_month_end;
  SELECT v_n + count(*) INTO v_n FROM deposit_events d
   WHERE d.entity_id = p_entity_id AND d.kind = 'applied_rent' AND d.voided_on IS NULL AND d.event_date <= p_month_end AND NOT gl_ar_held('payment', d.payment_id);
  -- Cash LLC: a deposit reaches the account when its payment posts, so an unposted payment on such a lease counts.
  SELECT v_n + count(*) INTO v_n FROM payments p JOIN gl_entities g ON g.id = p_entity_id AND g.accounting_basis = 'cash'
   WHERE p.payment_date BETWEEN v_start AND p_month_end
     AND p.lease_id IN (SELECT l.id FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties pr ON pr.id = u.property_id WHERE pr.gl_entity_id = p_entity_id)
     AND gl_payment_counts(p.method, p.stripe_status)
     AND NOT gl_ar_held('payment', p.id) AND coalesce(p.idempotency_key, '') NOT LIKE 'deposit-apply:%'
     AND EXISTS (SELECT 1 FROM charges c WHERE c.lease_id = p.lease_id AND c.type = 'security_deposit' AND c.voided_at IS NULL);
  IF v_n > 0 THEN
    RETURN QUERY SELECT false, 0::bigint, format('Post tenant activity through %s: %s item(s) that affect deposits are not in the ledger yet.', p_month_end, v_n); RETURN;
  END IF;
  -- The total can tie while one lease is short: a deposit listed under the wrong lease.
  SELECT b.lease_id, b.held_cents INTO v FROM deposit_balances(p_entity_id, p_month_end) b WHERE b.held_cents < 0 ORDER BY b.held_cents, b.lease_id LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT false, 0::bigint, format('The deposit of %s is below zero (%s). It was probably listed under another lease: record it as moved from that lease.', deposit_lease_label(v.lease_id), deposit_usd(v.held_cents)); RETURN;
  END IF;
  SELECT * INTO v FROM deposit_tieout(p_entity_id, p_month_end);
  RETURN QUERY SELECT true, 0::bigint, format('Deposits held per lease equal the deposits account: %s.', deposit_usd(v.ledger_cents));
END;
$$;

CREATE OR REPLACE FUNCTION close_check_affiliates(p_entity_id UUID, p_month_end DATE) RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v RECORD;
  v_bad RECORD;
  v_n INTEGER;
BEGIN
  SELECT * INTO v FROM owner_affiliate_ledger(p_entity_id, p_month_end);
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::bigint, 'This company was not found in Books.'::text; RETURN;
  END IF;
  -- Every counterpart that appears in either company's books.
  SELECT count(*) AS n, coalesce(sum(abs(q.net)), 0)::bigint AS off, (pg_catalog.array_agg(q.cp ORDER BY abs(q.net) DESC, q.cp))[1] AS worst, (pg_catalog.array_agg(q.net ORDER BY abs(q.net) DESC, q.cp))[1] AS worst_net INTO v_bad FROM (
    SELECT z.cp, sum(z.net)::bigint AS net FROM (
      SELECT p.counterparty_id AS cp, p.due_from_cents - p.due_to_cents AS net FROM owner_affiliate_positions(p_entity_id, p_month_end) p
      UNION ALL
      SELECT p.entity_id, p.due_from_cents - p.due_to_cents FROM owner_affiliate_positions(NULL, p_month_end) p WHERE p.counterparty_id = p_entity_id) z
     GROUP BY z.cp HAVING sum(z.net) <> 0) q;
  IF v.due_from_ledger <> v.due_from_detail OR v.due_to_ledger <> v.due_to_detail THEN
    RETURN QUERY SELECT false, abs(v.due_from_ledger - v.due_from_detail) + abs(v.due_to_ledger - v.due_to_detail),
      format('Due from shows %s and due to shows %s, but the affiliates listed add up to %s and %s; enter the opening affiliate balances, or replace hand-made entries with transfers.',
        deposit_usd(v.due_from_ledger), deposit_usd(v.due_to_ledger), deposit_usd(v.due_from_detail), deposit_usd(v.due_to_detail)); RETURN;
  END IF;
  IF v_bad.n > 0 THEN
    RETURN QUERY SELECT false, v_bad.off, format('%s affiliate(s) do not agree with this company; the largest is %s, off by %s. Compare the two companies'' opening affiliate balances.',
      v_bad.n, (SELECT name FROM gl_entities WHERE id = v_bad.worst), deposit_usd(abs(v_bad.worst_net))); RETURN;
  END IF;
  SELECT count(DISTINCT p.counterparty_id) INTO v_n FROM owner_affiliate_positions(p_entity_id, p_month_end) p;
  IF v_n = 0 AND NOT v.has_accounts THEN
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'No due from or due to account is chosen for this company and no transfer with an affiliate is recorded, so there is nothing to compare.'::text; RETURN;
  END IF;
  RETURN QUERY SELECT true, 0::bigint, format('Due from and due to agree with all %s affiliate(s).', v_n);
END;
$$;

-- ── Tenant activity when one tenant cannot post ────────────────────────────────────────────────
-- The run is one transaction, so one deposit that would go below zero (S3) used to stop every tenant's rent. This posts
-- the same items tenant by tenant, through the same functions and with every check at once, and keeps back only the
-- tenants that are refused, each with the reason. Leases do not share any balance the run reads. The close still
-- fails while anything waits (gl_close_check_tenant_activity), and with nobody else to post it is refused as before.
-- Every item must be on the lease it is listed under: split over two, a cash company's order would no longer hold.
-- p_items: as for gl_post_ar_batch, plus lease_id. Returns {posted, waiting: [{lease_id, items, message}]}.
CREATE OR REPLACE FUNCTION gl_post_ar_by_tenant(p_entity_id UUID, p_through DATE, p_items JSONB, p_posted_by TEXT) RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_basis TEXT;
  x RECORD;
  v_n INTEGER;
  v_posted INTEGER := 0;
  v_waiting JSONB := '[]'::jsonb;
  v_first TEXT;
  v_label TEXT;
  v_msg TEXT;
BEGIN
  SELECT accounting_basis INTO v_basis FROM gl_entities WHERE id = p_entity_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'gl: company not found' USING ERRCODE = 'no_data_found'; END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'gl: items must be a JSON array' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_items) AS i(kind TEXT, source_id UUID, lease_id UUID)
               LEFT JOIN charges c ON c.id = i.source_id AND i.kind LIKE 'charge%'
               LEFT JOIN payments p ON p.id = i.source_id AND i.kind LIKE 'payment%'
              WHERE coalesce(c.lease_id, p.lease_id) IS DISTINCT FROM i.lease_id) THEN
    RAISE EXCEPTION 'gl: an item is not on that lease; preview again' USING ERRCODE = 'check_violation';
  END IF;
  FOR x IN SELECT i.value OPERATOR(pg_catalog.->>) 'lease_id'::text AS lease, jsonb_agg(i.value ORDER BY i.ordinality) AS items
             FROM jsonb_array_elements(p_items) WITH ORDINALITY i GROUP BY 1 ORDER BY min(i.ordinality) LOOP
    BEGIN
      v_n := CASE WHEN v_basis = 'cash' THEN gl_post_ar_cash_batch(p_entity_id, p_through, x.items, p_posted_by) ELSE gl_post_ar_batch(p_entity_id, p_through, x.items, p_posted_by) END;
      SET CONSTRAINTS ALL IMMEDIATE; -- what would fail at commit fails here, for this tenant alone
      SET CONSTRAINTS ALL DEFERRED;
      v_posted := v_posted + v_n;
    EXCEPTION WHEN check_violation OR restrict_violation THEN
      IF SQLERRM NOT LIKE 'gl: %' THEN RAISE; END IF;
      v_first := coalesce(v_first, SQLERRM);
      v_label := deposit_lease_label(x.lease::uuid);
      v_msg := pg_catalog.substr(SQLERRM, 5);
      -- Not every rule names the tenant (an inactive account, for one), and the page lists these by message.
      IF v_label IS NOT NULL AND pg_catalog.strpos(v_msg, v_label) = 0 THEN v_msg := v_label || ': ' || v_msg; END IF;
      v_waiting := v_waiting || jsonb_build_object('lease_id', x.lease, 'items', jsonb_array_length(x.items), 'message', v_msg);
    END;
  END LOOP;
  IF v_posted = 0 AND v_first IS NOT NULL THEN
    RAISE EXCEPTION '%', v_first USING ERRCODE = 'check_violation';
  END IF;
  RETURN jsonb_build_object('posted', v_posted, 'waiting', v_waiting);
END;
$$;

-- ── Access (0044's pattern) ────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t TEXT;
  f RECORD;
  v_all TEXT[] := ARRAY['deposit_events', 'owner_members', 'owner_ownership_sets', 'owner_ownership_shares', 'owner_transfers', 'owner_transfer_splits', 'owner_affiliate_openings'];
BEGIN
  FOREACH t IN ARRAY v_all LOOP
    EXECUTE 'ALTER TABLE ' || t || ' ENABLE ROW LEVEL SECURITY';
    EXECUTE 'REVOKE ALL ON ' || t || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'REVOKE TRIGGER, TRUNCATE, REFERENCES ON ' || t || ' FROM service_role';
    IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
      EXECUTE 'REVOKE MAINTAIN ON ' || t || ' FROM service_role';
    END IF;
  END LOOP;
  REVOKE DELETE ON deposit_events, owner_transfers, owner_transfer_splits, owner_ownership_shares, owner_affiliate_openings FROM service_role;
  REVOKE UPDATE ON owner_transfer_splits, owner_ownership_sets, owner_ownership_shares FROM service_role;
  GRANT EXECUTE ON FUNCTION gl_lock_property_entity(uuid), gl_lock_unit_entity(uuid), gl_lock_lease_entity(uuid) TO service_role;
  FOR f IN SELECT p.oid::regprocedure::text AS sig FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND (p.proname LIKE 'deposit\_%' OR p.proname LIKE 'owner\_%'
                   OR p.proname IN ('gl_verify_doc_deposit_event', 'gl_verify_doc_owner_transfer', 'close_check_deposits', 'close_check_affiliates', 'gl_check_ar_tieout', 'gl_post_ar_by_tenant')) LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f.sig || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f.sig || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE deposit_events IS 'Security deposits recorded outside tenant billing, per lease. The register (deposit_movements) adds the billed ones from the ledger.';
COMMENT ON TABLE owner_transfers IS 'Transfers between companies, distributions and contributions a person made at the bank. Posts every side in one transaction.';
