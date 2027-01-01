// Invented books for measuring how much one request costs: an owner with `companies` companies, `properties`
// properties, `tenants` tenants and `years` years of history. Rows go in as plain SQL with triggers off, because
// posting this much through the app would take an hour; the tests that use it only read it or add to its last month.
import type { PGlite } from '@electric-sql/pglite'

export type Size = { companies: number; properties: number; tenants: number; years: number }
export const OWNER: Size = { companies: 20, properties: 15, tenants: 150, years: 6 }
/** Twice of everything, history included: four times the rows. */
export const DOUBLE: Size = { companies: 40, properties: 30, tenants: 300, years: 12 }

export type Seeded = {
  company: (n: number) => string
  account: (company: number, n: number) => string
  property: (n: number) => string
  bank: (company: number) => string
  lease: (n: number) => string
  /** First days of the months of history, oldest first; the last is the month before today's. */
  months: string[]
}
export const ACCOUNTS = 80
export const VENDORS = 60
/** Bills per company per month. */
const BILLS = 8

/**
 * A $1 check received yesterday from the tenant who owes most, who still owes the rest. The late-fee check posts
 * nothing when no payment is under 45 days old, and the seeded ones stop on the 11th of last month: too old from about the 27th.
 */
export const RECENT_PAYMENT = `INSERT INTO payments (lease_id, payment_date, amount, method, check_number)
  SELECT lease_id, CURRENT_DATE - 1, 1, 'check', 'recent' FROM ar_ledger ORDER BY balance DESC, lease_id LIMIT 1`

/** Today in Eastern time, as billing reads it: late on the last day of a month, UTC is already in the next one. */
export const easternToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())

export async function seedOwner(pg: PGlite, size: Size, today = new Date(`${easternToday()}T12:00:00Z`)): Promise<Seeded> {
  const { companies: E, properties: P, tenants: T, years } = size
  const n = years * 12
  const first = (back: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1)).toISOString().slice(0, 10)
  const months = Array.from({ length: n }, (_, i) => first(n - i))
  const start = months[0]
  const A = (e: string, a: string | number) => `md5('acct-' || ${e} || '-' || ${a})::uuid`
  const id = (kind: string, ...parts: string[]) => `md5('${kind}-' || ${parts.join(` || '-' || `)})::uuid`
  const day = (m: string, d: string | number) => `(DATE '${start}' + make_interval(months => ${m}, days => (${d}) - 1))::date`
  // Company p owns property p. One in five tenants is at the first property, the rest are spread evenly.
  await pg.exec(`
    BEGIN;
    SET LOCAL session_replication_role = replica;
    CREATE TEMP TABLE s_t AS SELECT t, CASE WHEN t % 5 = 0 AND t <= 150 THEN 1 ELSE 1 + (t % ${P}) END AS p, 150000 + ((t * 7919) % 400000) AS rent, 30000 + ((t * 104729) % 90000) AS cam FROM generate_series(1, ${T}) t;
    CREATE TEMP TABLE s_m AS SELECT m FROM generate_series(0, ${n - 1}) m;
    INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) SELECT ${id('ent', 'e')}, 'Sample Holdings ' || to_char(e, 'FM000') || ' LLC', CASE WHEN e = 2 THEN 'cash' ELSE 'accrual' END, '${start}' FROM generate_series(1, ${E}) e;
    INSERT INTO gl_accounts (id, entity_id, number, qb_name, account_type, qb_account_type)
      SELECT ${A('e', 'a')}, ${id('ent', 'e')}, (1000 + a * 10)::text,
        CASE a WHEN 1 THEN 'Operating Checking' WHEN 2 THEN 'Undeposited Funds' WHEN 3 THEN 'Accounts Receivable' WHEN 4 THEN 'Prepaid Rent' WHEN 5 THEN 'Rental Income' WHEN 6 THEN 'CAM Income'
          WHEN 7 THEN 'Late Fee Income' WHEN 8 THEN 'Security Deposits Held' WHEN 9 THEN 'Accounts Payable' WHEN 10 THEN 'Mortgage Payable' WHEN 11 THEN 'Member Equity' WHEN 12 THEN 'Mortgage Interest'
          ELSE CASE WHEN a <= 60 THEN 'Property Expenses:Category ' WHEN a <= 66 THEN 'Other Income:Kind ' WHEN a <= 74 THEN 'Fixed Assets:Building Component ' ELSE 'Accrued Liability ' END || a END,
        CASE WHEN a IN (1, 2, 3) OR a BETWEEN 67 AND 74 THEN 'asset' WHEN a IN (4, 8, 9, 10) OR a > 74 THEN 'liability' WHEN a = 11 THEN 'equity' WHEN a IN (5, 6, 7) OR a BETWEEN 61 AND 66 THEN 'income' ELSE 'expense' END,
        CASE WHEN a = 1 THEN 'BANK' WHEN a = 2 THEN 'OCASSET' WHEN a = 3 THEN 'AR' WHEN a = 9 THEN 'AP' WHEN a = 10 THEN 'LTLIAB' WHEN a IN (4, 8) OR a > 74 THEN 'OCLIAB' WHEN a = 11 THEN 'EQUITY'
          WHEN a IN (5, 6, 7) OR a BETWEEN 61 AND 66 THEN 'INC' WHEN a BETWEEN 67 AND 74 THEN 'FIXASSET' ELSE 'EXP' END
      FROM generate_series(1, ${E}) e, generate_series(1, ${ACCOUNTS}) a;
    INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) SELECT ${id('ent', 'e')}, 'accounts_payable', ${A('e', 9)}, 't' FROM generate_series(1, ${E}) e;
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) SELECT ${id('ent', 'e')}, r.role, ${A('e', 'r.a')}, 't'
      FROM generate_series(1, ${E}) e, (VALUES ('ar', 3), ('undeposited_funds', 2), ('prepaid_rent', 4), ('rent', 5), ('cam_estimate', 6), ('late_fee', 7), ('security_deposit', 8)) r(role, a) WHERE NOT (e = 2 AND r.role = 'ar');
    INSERT INTO properties (id, name, address, city, state, zip, total_sf, property_type, entity_llc, gl_entity_id, cam_denominator_rsf)
      SELECT ${id('prop', 'p')}, 'Sample Business Park ' || p, p || '00 Invented Way', 'Sampletown', 'OH', '00000', 100000, 'industrial', 'Sample Holdings ' || to_char(p, 'FM000') || ' LLC', ${id('ent', 'p')}, 100000 FROM generate_series(1, ${P}) p;
    INSERT INTO units (id, property_id, suite, sf, status) SELECT ${id('unit', 't')}, ${id('prop', 'p')}, 'Suite ' || t, 2500, 'occupied' FROM s_t;
    INSERT INTO tenants (id, name, contact_name, contact_email, stripe_customer_id) SELECT ${id('ten', 't')}, 'Invented Tenant ' || t || ' Inc', 'Contact ' || t, 'tenant' || t || '@example.com', 'cus_sample' || t FROM s_t;
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, status, rent_type, base_rent_monthly, cam_estimate_monthly, security_deposit)
      SELECT ${id('lease', 't')}, ${id('ten', 't')}, ${id('unit', 't')}, '${start}', '${start}'::date + interval '${years + 3} years', 'active', 'nnn', rent / 100.0, cam / 100.0, rent / 100.0 FROM s_t;
    INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source)
      SELECT ${id('lease', 't')}, ('${start}'::date + make_interval(years => y))::date, ('${start}'::date + make_interval(years => y + 1) - interval '1 day')::date, rent / 100.0, 'manual' FROM s_t, generate_series(0, ${years + 2}) y;
    INSERT INTO lease_recurring_charges (lease_id, type, description, amount_monthly, effective_start, effective_end, source)
      SELECT ${id('lease', 't')}, 'cam_estimate', 'CAM estimate', cam / 100.0, '${start}', '${start}'::date + interval '${years + 3} years', 'manual' FROM s_t;

    -- Rent and CAM every month; every fourth tenant has not paid the last two.
    CREATE TEMP TABLE s_c AS SELECT ${id('chg', 't', 'm', 'k')} AS id, t, p, m, k, CASE k WHEN 1 THEN rent ELSE cam END AS cents, ${day('m', 1)} AS d, ${id('je-chg', 't', 'm', 'k')} AS entry FROM s_t, s_m, generate_series(1, 2) k;
    INSERT INTO charges (id, lease_id, charge_date, due_date, period_start, period_end, type, amount, description, source, idempotency_key)
      SELECT id, ${id('lease', 't')}, d, d, d, (d + interval '1 month' - interval '1 day')::date, CASE k WHEN 1 THEN 'rent' ELSE 'cam_estimate' END, cents / 100.0, CASE k WHEN 1 THEN 'Rent ' ELSE 'CAM estimate ' END || to_char(d, 'YYYY-MM'), 'auto', 'seed-' || t || '-' || m || '-' || k FROM s_c;
    CREATE TEMP TABLE s_p AS SELECT ${id('pay', 't', 'm')} AS id, t, p, m, rent + cam AS cents, ${day('m', '3 + t % 9')} AS d, ${id('je-pay', 't', 'm')} AS entry FROM s_t, s_m WHERE NOT (t % 4 = 0 AND m >= ${n - 2});
    INSERT INTO payments (id, lease_id, payment_date, amount, method, check_number, created_at) SELECT id, ${id('lease', 't')}, d, cents / 100.0, 'check', (1000 + m)::text, d FROM s_p;

    -- The ledger. The last month of tenant activity is not posted yet, and company 2 keeps cash books.
    CREATE TEMP TABLE s_j (id uuid, e int, d date, memo text, source text);
    CREATE TEMP TABLE s_l (entry uuid, e int, a int, n int, dr bigint, cr bigint);
    INSERT INTO s_j SELECT ${id('je-open', 'e')}, e, '${start}'::date - 1, 'Opening balance', 'opening_balance' FROM generate_series(1, ${E}) e;
    INSERT INTO s_l SELECT ${id('je-open', 'e')}, e, x.a, x.a, x.dr, x.cr FROM generate_series(1, ${E}) e, (VALUES (1, 50000000, 0), (67, 900000000, 0), (10, 0, 200000000), (11, 0, 750000000)) x(a, dr, cr);
    INSERT INTO s_j SELECT entry, p, d, 'Charge ' || CASE k WHEN 1 THEN 'rent: Rent ' ELSE 'cam_estimate: CAM estimate ' END || to_char(d, 'YYYY-MM'), 'ar_posting' FROM s_c WHERE p <> 2 AND m < ${n - 1};
    INSERT INTO s_l SELECT entry, p, x.a, x.n, CASE x.n WHEN 1 THEN cents ELSE 0 END, CASE x.n WHEN 2 THEN cents ELSE 0 END FROM s_c, LATERAL (VALUES (3, 1), (4 + k, 2)) x(a, n) WHERE p <> 2 AND m < ${n - 1};
    INSERT INTO s_j SELECT entry, p, d, 'Payment (check)', 'ar_posting' FROM s_p WHERE m < ${n - 1};
    INSERT INTO s_l SELECT entry, p, x.a, x.n, CASE x.n WHEN 1 THEN cents ELSE 0 END, CASE x.n WHEN 2 THEN cents ELSE 0 END FROM s_p, LATERAL (VALUES (2, 1), (CASE p WHEN 2 THEN 5 ELSE 3 END, 2)) x(a, n) WHERE m < ${n - 1};
    INSERT INTO gl_ar_postings (entity_id, kind, source_id, entry_id) SELECT ${id('ent', 'p')}, 'charge', id, entry FROM s_c WHERE p <> 2 AND m < ${n - 1} UNION ALL SELECT ${id('ent', 'p')}, 'payment', id, entry FROM s_p WHERE p <> 2 AND m < ${n - 1};
    INSERT INTO gl_ar_cash_events (id, seq, entity_id, lease_id, kind, source_id, event_date, alloc_date, posted_by) SELECT ${id('ev', 'x.id')}, row_number() OVER (ORDER BY x.d, x.kind, x.id), ${id('ent', '2')}, ${id('lease', 'x.t')}, x.kind, x.id, x.d, x.d, 't'
      FROM (SELECT id, t, d, 'charge' AS kind FROM s_c WHERE p = 2 AND m < ${n - 1} UNION ALL SELECT id, t, d, 'payment' FROM s_p WHERE p = 2 AND m < ${n - 1}) x;
    INSERT INTO gl_ar_cash_entries (event_id, leg, entity_id, entry_id) SELECT ${id('ev', 'id')}, 'cash', ${id('ent', '2')}, entry FROM s_p WHERE p = 2 AND m < ${n - 1};
    INSERT INTO gl_ar_tieouts (entity_id, as_of, app_ar_cents, gl_ar_cents, opening_entry_id, confirmed_by) SELECT ${id('ent', 'e')}, '${start}'::date - 1, 0, 0, ${id('je-open', 'e')}, 't' FROM generate_series(1, ${E}) e;

    -- Bills: ${BILLS} a month per company, two lines each, paid the month after by check.
    INSERT INTO vendors (id, name, legal_name, address, tax_classification, is_attorney, tin_last4, w9_received_on) SELECT ${id('ven', 'v')}, 'Invented Vendor ' || to_char(v, 'FM000') || ' Services', 'Invented Vendor ' || v || ' LLC', v || ' Example Road, Sampletown', CASE WHEN v % 3 = 0 THEN 's_corp' ELSE 'llc_partnership' END, FALSE, '0000', CASE WHEN v % 7 <> 0 THEN DATE '2020-01-01' END FROM generate_series(1, ${VENDORS}) v;
    CREATE TEMP TABLE s_b AS SELECT ${id('bill', 'e', 'm', 'b')} AS id, e, m, b, 1 + (b * 7 + e * 3 + CASE WHEN b > 5 THEN m ELSE 0 END) % ${VENDORS} AS v, 20000 + (e * 31 + m * 977 + b * 7919) % 300000 AS cents, ${day('m', '2 + b * 3')} AS d, ${day('m + 1', '1 + b')} AS paid FROM generate_series(1, ${E}) e, s_m, generate_series(1, ${BILLS}) b;
    INSERT INTO bills (id, entity_id, vendor_id, bill_number, number_key, bill_date, due_date, memo, total_cents, status, posting_date, created_by, approved_by, approved_at)
      SELECT id, ${id('ent', 'e')}, ${id('ven', 'v')}, 'INV-' || e || '-' || m || '-' || b, 'inv' || e || 'x' || m || 'x' || b, d, d + 30, 'Service for ' || to_char(d, 'YYYY-MM'), cents, 'approved', d, 't', 't', d FROM s_b;
    INSERT INTO bill_lines (id, bill_id, entity_id, line_no, account_id, amount_cents, memo, property_id, category, recoverable, tax_box)
      SELECT ${id('bl', 'id', 'l')}, id, ${id('ent', 'e')}, l, ${A('e', '12 + b * 2 + l')}, CASE l WHEN 1 THEN cents - 5000 ELSE 5000 END, 'Line ' || l, CASE WHEN e <= ${P} THEN ${id('prop', 'e')} END, CASE WHEN e <= ${P} THEN 'maintenance' END, e <= ${P}, CASE WHEN v % 11 = 0 THEN NULL WHEN l = 1 THEN 'nec' ELSE 'none' END FROM s_b, generate_series(1, 2) l;
    INSERT INTO expenses (id, property_id, expense_date, category, vendor, amount, description, recoverable, bill_line_id)
      SELECT ${id('exp', 'id', 'l')}, ${id('prop', 'e')}, d, 'maintenance', 'Invented Vendor ' || to_char(v, 'FM000') || ' Services', CASE l WHEN 1 THEN cents - 5000 ELSE 5000 END / 100.0, 'Line ' || l, TRUE, ${id('bl', 'id', 'l')} FROM s_b, generate_series(1, 2) l WHERE e <= ${P};
    INSERT INTO s_j SELECT ${id('je-bill', 'id')}, e, d, 'Bill INV-' || e || '-' || m || '-' || b || ' from Invented Vendor ' || v, 'document' FROM s_b;
    INSERT INTO s_l SELECT ${id('je-bill', 'id')}, e, x.a, x.n, x.dr, x.cr FROM s_b, LATERAL (VALUES (13 + b * 2, 1, cents - 5000, 0), (14 + b * 2, 2, 5000, 0), (9, 3, 0, cents)) x(a, n, dr, cr);
    CREATE TEMP TABLE s_bp AS SELECT *, ${id('bp', 'id')} AS pay, ${id('je-bp', 'id')} AS entry, 100 + m * ${BILLS} + b AS chk FROM s_b WHERE m < ${n - 1};
    INSERT INTO bill_payments (id, entity_id, vendor_id, payment_date, posting_date, method, reference, account_id, amount_cents, request_id, created_by) SELECT pay, ${id('ent', 'e')}, ${id('ven', 'v')}, paid, paid, 'check', chk::text, ${A('e', 1)}, cents, pay, 't' FROM s_bp;
    INSERT INTO bill_payment_applications (entity_id, payment_id, bill_id, amount_cents) SELECT ${id('ent', 'e')}, pay, id, cents FROM s_bp;
    INSERT INTO bill_payment_allocations (payment_id, bill_id, line_id, amount_cents) SELECT pay, id, ${id('bl', 'id', 'l')}, CASE l WHEN 1 THEN cents - 5000 ELSE 5000 END FROM s_bp, generate_series(1, 2) l;
    INSERT INTO s_j SELECT entry, e, paid, 'Bill payment, check ' || chk, 'document' FROM s_bp;
    INSERT INTO s_l SELECT entry, e, x.a, x.n, CASE x.n WHEN 1 THEN cents ELSE 0 END, CASE x.n WHEN 2 THEN cents ELSE 0 END FROM s_bp, (VALUES (9, 1), (1, 2)) x(a, n);
    INSERT INTO gl_document_postings (entity_id, doc_type, doc_id, event, entry_id, posted_by) SELECT ${id('ent', 'e')}, 'bill', id, 'post', ${id('je-bill', 'id')}, 't' FROM s_b UNION ALL SELECT ${id('ent', 'e')}, 'bill_payment', pay, 'post', entry, 't' FROM s_bp;

    -- A loan payment typed in each month.
    CREATE TEMP TABLE s_g AS SELECT e, m, ${id('je-loan', 'e', 'm')} AS entry, ${day('m', 10)} AS d FROM generate_series(1, ${E}) e, s_m;
    INSERT INTO s_j SELECT entry, e, d, 'Mortgage payment', 'manual' FROM s_g WHERE m < ${n - 1};
    INSERT INTO s_l SELECT entry, e, x.a, x.n, x.dr, x.cr FROM s_g, (VALUES (12, 1, 900000, 0), (10, 2, 335000, 0), (1, 3, 0, 1235000)) x(a, n, dr, cr) WHERE m < ${n - 1};

    -- The bank: one line per tenant check, bill check and loan payment. All matched except the last month,
    -- and company 4, which has imported its whole history and matched none of it.
    INSERT INTO bank_accounts (id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) SELECT ${id('bank', 'e')}, ${id('ent', 'e')}, ${A('e', 1)}, 'Operating checking', '0000', '${start}'::date - 1, 50000000, 't' FROM generate_series(1, ${E}) e;
    INSERT INTO bank_imports (id, bank_account_id, file_name, file_format, file_sha256, line_count, imported_by) SELECT ${id('imp', 'e', 'm')}, ${id('bank', 'e')}, 'statement.csv', 'csv', repeat('0', 64), 1, 't' FROM generate_series(1, ${E}) e, s_m;
    INSERT INTO bank_rules (bank_account_id, name, match_text, direction, memo, lines, created_by) SELECT ${id('bank', 'e')}, 'Loan payment', 'example savings loan', 'out', 'Mortgage payment', jsonb_build_array(
      jsonb_build_object('method', 'interest', 'account_id', ${A('e', 12)}, 'annual_rate_ppm', 57500, 'day_count', '30/360', 'loan_account_id', ${A('e', 10)}), jsonb_build_object('method', 'remainder', 'account_id', ${A('e', 10)})), 't' FROM generate_series(1, ${E}) e;
    CREATE TEMP TABLE s_x (id uuid, e int, m int, d date, cents bigint, text text, chk text, line_entry uuid, src uuid);
    INSERT INTO s_x SELECT ${id('bt-pay', 'id')}, p, m, d + 1, cents, 'MOBILE DEPOSIT INVENTED TENANT ' || t, NULL, NULL, entry FROM s_p WHERE m < ${n - 1};
    INSERT INTO s_x SELECT ${id('bt-bp', 'id')}, e, m + 1, paid + 3, -cents, 'CHECK ' || chk, chk::text, entry, NULL FROM s_bp WHERE m < ${n - 2};
    INSERT INTO s_x SELECT ${id('bt-loan', 'e', 'm')}, e, m, d, -1235000, 'EXAMPLE SAVINGS LOAN PMT', NULL, entry, NULL FROM s_g WHERE m < ${n - 1};
    INSERT INTO bank_transactions (id, entity_id, bank_account_id, import_id, posted_date, amount_cents, description, check_number, occurrence) SELECT id, ${id('ent', 'e')}, ${id('bank', 'e')}, ${id('imp', 'e', 'm')}, d, cents, text, chk, 1 FROM s_x;
    INSERT INTO bank_matches (id, entity_id, bank_account_id, kind, item_id, automatic, confidence, reason, matched_by) SELECT ${id('bm', 'id')}, ${id('ent', 'e')}, ${id('bank', 'e')}, CASE WHEN src IS NULL THEN 'ledger' ELSE 'deposit' END, CASE WHEN src IS NOT NULL THEN ${id('bi', 'id')} END, TRUE, 95, 'Same amount and check number', 't' FROM s_x WHERE m < ${n - 2} AND e <> 4;
    INSERT INTO bank_items (id, entity_id, bank_account_id, bank_transaction_id, kind, entry_date, memo, amount_cents, posted_by) SELECT ${id('bi', 'id')}, ${id('ent', 'e')}, ${id('bank', 'e')}, id, 'deposit', d, 'Deposit: ' || text, cents, 't' FROM s_x WHERE src IS NOT NULL AND m < ${n - 2} AND e <> 4;
    INSERT INTO s_j SELECT ${id('je-bi', 'id')}, e, d, 'Deposit: ' || text, 'document' FROM s_x WHERE src IS NOT NULL AND m < ${n - 2} AND e <> 4;
    INSERT INTO s_l SELECT ${id('je-bi', 'id')}, e, x.a, x.n, CASE x.n WHEN 1 THEN cents ELSE 0 END, CASE x.n WHEN 2 THEN cents ELSE 0 END FROM s_x, (VALUES (1, 1), (2, 2)) x(a, n) WHERE src IS NOT NULL AND m < ${n - 2} AND e <> 4;
    INSERT INTO gl_document_postings (entity_id, doc_type, doc_id, event, entry_id, posted_by) SELECT ${id('ent', 'e')}, 'bank_item', ${id('bi', 'id')}, 'post', ${id('je-bi', 'id')}, 't' FROM s_x WHERE src IS NOT NULL AND m < ${n - 2} AND e <> 4;

    INSERT INTO gl_journal_entries (id, entity_id, entry_date, memo, source, posted_by) SELECT id, ${id('ent', 'e')}, d, memo, source, 't' FROM s_j;
    INSERT INTO gl_journal_lines (id, entry_id, entity_id, account_id, line_no, debit_cents, credit_cents) SELECT ${id('jl', 'entry', 'n')}, entry, ${id('ent', 'e')}, ${A('e', 'a')}, n, dr, cr FROM s_l;
    INSERT INTO bank_item_sources (item_id, journal_line_id, amount_cents) SELECT ${id('bi', 'id')}, ${id('jl', 'src', '1')}, cents FROM s_x WHERE src IS NOT NULL AND m < ${n - 2} AND e <> 4;
    INSERT INTO bank_match_lines (entity_id, match_id, bank_transaction_id) SELECT ${id('ent', 'e')}, ${id('bm', 'id')}, id FROM s_x WHERE m < ${n - 2} AND e <> 4;
    INSERT INTO bank_match_lines (entity_id, match_id, journal_line_id) SELECT ${id('ent', 'e')}, ${id('bm', 'id')}, CASE WHEN src IS NOT NULL THEN ${id('jl', id('je-bi', 'id'), '1')} WHEN cents = -1235000 AND text LIKE 'EXAMPLE%' THEN ${id('jl', 'line_entry', '3')} ELSE ${id('jl', 'line_entry', '2')} END FROM s_x WHERE m < ${n - 2} AND e <> 4;

    -- QuickBooks trial balances of the last two years, equal to the books but for one account.
    CREATE TEMP TABLE s_q AS SELECT e, m, ${id('tb', 'e', 'm')} AS id FROM generate_series(1, ${E}) e, s_m WHERE m >= ${n - 24};
    INSERT INTO qb_trial_balances (id, entity_id, month, file_name, file_sha256, imported_by) SELECT id, ${id('ent', 'e')}, ${day('m', 1)}, 'tb.csv', md5(id::text) || md5(id::text), 't' FROM s_q;
    INSERT INTO qb_trial_balance_lines (trial_balance_id, entity_id, account_id, net_cents) SELECT id, ${id('ent', 'e')}, ${A('e', 'a')}, CASE WHEN a <= 40 THEN 100000 + a * 13 ELSE -(100000 + (81 - a) * 13) END FROM s_q, generate_series(1, ${ACCOUNTS}) a;
    INSERT INTO gl_periods (entity_id, period_start, status, locked_at, locked_by) SELECT ${id('ent', 'e')}, ${day('m', 1)}, CASE WHEN m < ${n - 3} THEN 'locked' ELSE 'open' END, CASE WHEN m < ${n - 3} THEN now() END, CASE WHEN m < ${n - 3} THEN 't' END FROM generate_series(1, ${E}) e, s_m;
    DROP TABLE s_t, s_m, s_c, s_p, s_j, s_l, s_b, s_bp, s_g, s_x, s_q;
    COMMIT;
    SELECT setval(pg_get_serial_sequence('gl_ar_cash_events', 'seq'), (SELECT coalesce(max(seq), 1) FROM gl_ar_cash_events)) WHERE pg_get_serial_sequence('gl_ar_cash_events', 'seq') IS NOT NULL;
    ANALYZE;`)
  const { rows } = await pg.query<{ k: string; id: string }>(`
    SELECT 'c' || i AS k, md5('ent-' || i)::uuid AS id FROM generate_series(1, ${E}) i UNION ALL SELECT 'p' || i, md5('prop-' || i)::uuid FROM generate_series(1, ${P}) i
    UNION ALL SELECT 'b' || i, md5('bank-' || i)::uuid FROM generate_series(1, ${E}) i UNION ALL SELECT 'l' || i, md5('lease-' || i)::uuid FROM generate_series(1, ${T}) i
    UNION ALL SELECT 'a' || e || '-' || a, md5('acct-' || e || '-' || a)::uuid FROM generate_series(1, ${E}) e, generate_series(1, ${ACCOUNTS}) a`)
  const ids = new Map(rows.map((r) => [r.k, r.id]))
  const get = (k: string) => { const v = ids.get(k); if (!v) throw new Error(`no ${k} in the sample`); return v }
  return {
    company: (i) => get(`c${i}`), account: (e, a) => get(`a${e}-${a}`), property: (i) => get(`p${i}`), bank: (i) => get(`b${i}`), lease: (i) => get(`l${i}`),
    months,
  }
}
