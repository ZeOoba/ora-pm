// The heaviest requests the app gets, as a person or a scheduled job would make them, on the books of ./seed.
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { expect } from 'vitest'
import { monthlyInterest } from '../../server/lib/bank-match'
import type { PgliteSupabase } from '../fixtures/pglite-supabase'
import { RECENT_PAYMENT, type Seeded, type Size } from './seed'

export type Call = { path: string; body?: unknown; cron?: boolean; env?: Record<string, string> }
export type Scenario = { name: string; group: string; call: Call | ((previous: { data: Record<string, unknown> }) => Call); before?: string; status?: number; check?: (reply: unknown) => Promise<void> }

const CSV_HEAD = 'Date,Description,Amount,Balance'
const us = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8)}/${iso.slice(0, 4)}`
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const monthEnd = (first: string) => addDays(new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)), 1)).toISOString().slice(0, 10), -1)

/** A bank export: `count` lines spread from one day to another. */
function statement(from: string, to: string, count: number): string {
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)
  let balance = 50_000_000
  const rows = Array.from({ length: count }, (_, i) => {
    const cents = i % 3 === 0 ? -(12_345 + i * 101) : 154_321 + i * 97
    balance += cents
    return `${us(addDays(from, Math.floor((i * (span + 1)) / count)))},${cents < 0 ? `CHECK ${20_000 + i}` : `MOBILE DEPOSIT INVENTED TENANT ${i}`},${(cents / 100).toFixed(2)},${(balance / 100).toFixed(2)}`
  })
  return [CSV_HEAD, ...rows].join('\r\n')
}
function ofx(from: string, to: string, count: number): string {
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)
  const tx = Array.from({ length: count }, (_, i) => {
    const cents = i % 3 === 0 ? -(12_345 + i * 101) : 154_321 + i * 97
    return `<STMTTRN><TRNTYPE>${cents < 0 ? 'DEBIT' : 'CREDIT'}<DTPOSTED>${addDays(from, Math.floor((i * (span + 1)) / count)).replace(/-/g, '')}120000<TRNAMT>${(cents / 100).toFixed(2)}<FITID>F${i}A${from.replace(/-/g, '')}<NAME>INVENTED PARTY ${i}</STMTTRN>`
  }).join('\n')
  return `OFXHEADER:100\n\n<OFX><SIGNONMSGSRSV1></SIGNONMSGSRSV1><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>000000000<ACCTID>0000<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><DTSTART>${from.replace(/-/g, '')}<DTEND>${to.replace(/-/g, '')}\n${tx}\n</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`
}
async function leasePdf(pages: number): Promise<string> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.TimesRoman)
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage()
    for (let l = 0; l < 48; l++) page.drawText(`${p + 1}.${l + 1} Tenant shall pay Landlord the sums stated in this Section without demand, offset or deduction of any kind.`, { x: 50, y: 740 - l * 14, size: 10, font })
  }
  return Buffer.from(await doc.save()).toString('base64')
}

/** In order: reads first, then the requests that write. A function takes the previous scenario's reply (preview, then apply). */
export async function scenarios(sb: PgliteSupabase, s: Seeded, size: Size, today: string): Promise<Scenario[]> {
  const all = Array.from({ length: size.companies }, (_, i) => s.company(i + 1)).join(',')
  const last = s.months[s.months.length - 1]
  const eom = monthEnd(last)
  const month = last.slice(0, 7)
  const yearAgo = s.months[s.months.length - 12]
  const lastYear = String(Number(today.slice(0, 4)) - 1)
  const [c1, c2, c3] = [s.company(1), s.company(2), s.company(3)]
  const thisMonth = `${today.slice(0, 7)}-01`
  // A second bank account with nothing in it, for the first import.
  await sb.pg.exec(`SET session_replication_role = replica; INSERT INTO gl_accounts (id, entity_id, number, qb_name, account_type, qb_account_type) VALUES (md5('new-acct')::uuid, '${c3}', '1005', 'Second Checking', 'asset', 'BANK');
    INSERT INTO bank_accounts (id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (md5('new-bank')::uuid, '${c3}', md5('new-acct')::uuid, 'Second checking', '0000', '${addDays(s.months[0], -1)}', 0, 't'); SET session_replication_role = origin;`)
  const fresh = (await sb.pg.query<{ id: string }>(`SELECT md5('new-bank')::uuid AS id`)).rows[0].id
  const names = (await sb.pg.query<{ number: string; qb_name: string }>(`SELECT number, qb_name FROM gl_accounts WHERE entity_id = '${c1}' ORDER BY number`)).rows
  const total = names.reduce((n, _, i) => n + (i % 2 ? 0 : 1000 + i / 2), 0).toFixed(2)
  const tb = (date: string) => ['Sample Holdings 001 LLC,,', 'Trial Balance,,', `"As of ${us(date)}",,`, 'Accrual Basis,,', 'Account,Debit,Credit', ...names.map((a, i) => `${a.number} · ${a.qb_name},${i % 2 ? '' : (1000 + Math.floor(i / 2)).toFixed(2)},${i % 2 ? (1000 + Math.floor(i / 2)).toFixed(2) : ''}`), `TOTAL,${total},${total}`].join('\n')
  const iif = ['!ACCNT\tNAME\tREFNUM\tTIMESTAMP\tACCNTTYPE\tOBAMOUNT\tDESC\tACCNUM\tSCD\tBANKNUM\tEXTRA\tHIDDEN\tDELCOUNT\tUSEID', ...Array.from({ length: 400 }, (_, i) => `ACCNT\tNew Expense ${i}\t${i}\t1\tEXP\t\t\t${7000 + i}\t\t\t\tN\t0\tN`)].join('\r\n')
  const aging = [',Sample Holdings 001 LLC', ',A/R Aging Summary', `,"As of ${us(eom)}"`, '', ',,Current,1 - 30,31 - 60,61 - 90,> 90,TOTAL', ...Array.from({ length: 30 }, (_, i) => `,Invented Tenant ${(i + 1) * 5} Inc,10.00,0.00,0.00,0.00,0.00,10.00`), ',TOTAL,300.00,0.00,0.00,0.00,0.00,300.00'].join('\n')
  const hashed = (path: string, body: object) => (p: { data: Record<string, unknown> }): Call => ({ path, body: { ...body, apply: true, expected_plan_hash: p.data.plan_hash } })
  const importTo = (bank: string) => `/api/banking/accounts/${bank}/import`
  const books = `/api/gl-reports`
  const get = (group: string, name: string, path: string): Scenario => ({ group, name, call: { path } })
  const monthFile = { text: statement(thisMonth, today, 45), file_name: 'month.csv' }
  const ofxFile = { text: ofx(thisMonth, today, 45), file_name: 'month.ofx' }
  const yearFile = { text: statement(yearAgo, eom, 500), file_name: 'year.csv' }
  const allFile = { text: statement(s.months[0], eom, Math.min(9_900, 500 * size.years)), file_name: 'history.csv' }
  const pdf = await leasePdf(40)
  const stripe = { STRIPE_SECRET_KEY: 'sk_test_invented' }
  return [
    get('Light', 'Tenant list', '/api/tenants'),
    get('Light', 'Dashboard rent roll', '/api/reports/rent-roll'),
    get('Statements', 'Balance sheet, every company, 2 dates', `${books}/balance-sheet?as_of=${eom}&compare_as_of=${addDays(yearAgo, -1)}&entity_ids=${all}`),
    get('Statements', 'Balance sheet, companies side by side', `${books}/balance-sheet?as_of=${eom}&view=companies&entity_ids=${all}`),
    get('Statements', 'Income statement, every company, 3 periods', `${books}/income-statement?from=${last}&to=${eom}&compare=prior_period,prior_year&entity_ids=${all}`),
    get('Statements', 'Income statement by month, every company', `${books}/income-statement-months?through=${eom}&entity_ids=${all}`),
    get('Statements', 'Income statement by month, one company', `${books}/income-statement-months?through=${eom}&entity_ids=${c1}`),
    get('Statements', 'Cash flow, every company, a year', `${books}/cash-flow?from=${yearAgo}&to=${eom}&view=total&entity_ids=${all}`),
    get('Statements', 'Trial balance, every company', `${books}/trial-balance?as_of=${eom}&entity_ids=${all}`),
    get('Statements', 'Excel: income statement by month, every company', `${books}/income-statement-months?through=${eom}&format=xlsx&entity_ids=${all}`),
    get('Statements', 'Excel: balance sheet side by side', `${books}/balance-sheet?as_of=${eom}&view=companies&format=xlsx&entity_ids=${all}`),
    get('Statements', 'Excel: trial balance, every company', `${books}/trial-balance?as_of=${eom}&format=xlsx&entity_ids=${all}`),
    get('Statements', 'Account detail, checking, one month', `${books}/account-ledger?entity_id=${c1}&account_id=${s.account(1, 1)}&from=${last}&to=${eom}`),
    get('Statements', 'Account detail, checking, a year', `${books}/account-ledger?entity_id=${c1}&account_id=${s.account(1, 1)}&from=${yearAgo}&to=${eom}`),
    get('Statements', 'Excel: account detail, checking, all years', `${books}/account-ledger?entity_id=${c1}&account_id=${s.account(1, 1)}&from=${s.months[0]}&to=${eom}&format=xlsx`),
    get('Close', 'Month-end board, every company', `/api/close?month=${month}`),
    get('Close', 'Close checks, one company', `/api/close/${c1}/${month}`),
    get('Close', 'Days to close, 12 months', `/api/close/history?through=${month}`),
    get('Bank', 'Work list, a month unmatched', `/api/banking/accounts/${s.bank(1)}/suggestions`),
    { ...get('Bank', 'Work list, all years unmatched', `/api/banking/accounts/${s.bank(4)}/suggestions`), check: async (reply) => {
      const { data } = reply as { data: { months: string[]; lines: { posted_date: string; amount_cents: number; rule: { lines: { net_cents: number }[] } | null }[] } }
      const loans = data.lines.filter((l) => l.rule)
      expect(loans.length).toBe(s.months.length - 1)
      // Each payment's interest is on what the ledger says the loan owed the day before.
      for (const l of [loans[0], loans[1], loans[loans.length - 1]]) {
        const { rows } = await sb.pg.query<{ b: number }>(`SELECT -gl_account_balance('${s.company(4)}', '${s.account(4, 10)}', '${l.posted_date}'::date - 1) AS b`)
        expect(l.rule!.lines[0].net_cents).toBe(monthlyInterest(Number(rows[0].b), 57_500, '30/360', l.posted_date))
      }
      expect(data.months).toEqual((await sb.pg.query<{ m: string }>(`SELECT DISTINCT to_char(posted_date, 'YYYY-MM') AS m FROM bank_transactions WHERE bank_account_id = '${s.bank(4)}' ORDER BY 1`)).rows.map((r) => r.m))
    } },
    { group: 'Bank', name: 'Match preview, a month', call: { path: `/api/banking/accounts/${s.bank(1)}/matches/auto`, body: {} } },
    get('Bank', 'Bank lines, one month', `/api/banking/accounts/${s.bank(1)}/lines?month=${s.months[s.months.length - 2].slice(0, 7)}`),
    get('Bank', 'Reconciliation', `/api/banking/accounts/${s.bank(1)}/reconciliation?statement_date=${eom}`),
    { group: 'Bank', name: 'Import a month (CSV, 45 lines), preview', call: { path: importTo(s.bank(1)), body: monthFile } },
    { group: 'Bank', name: 'Import a month (OFX, 45 lines), preview', call: { path: importTo(s.bank(1)), body: ofxFile } },
    { group: 'Bank', name: 'First import, a year (CSV, 500 lines), preview', call: { path: importTo(fresh), body: yearFile } },
    { group: 'Bank', name: 'First import, all years in one file, preview', call: { path: importTo(fresh), body: allFile } },
    get('1099', '1099 report', `/api/tax-forms/1099?year=${lastYear}`),
    get('1099', '1099 CSV', `/api/tax-forms/1099.csv?year=${lastYear}`),
    get('Compare', 'Comparison status, every company, 12 months', `/api/compare/status?from=${yearAgo}&to=${last}`),
    get('Compare', 'Comparison, one company, one month', `/api/compare/${c1}?month=${last}`),
    { group: 'Compare', name: 'Trial balance import, preview', call: { path: `/api/compare/${c1}/trial-balance`, body: { month: last, csv: tb(eom), file_name: 'tb.csv' } } },
    get('Compare', 'Possible errors, one month', `/api/compare/findings?from=${last}&to=${last}`),
    get('Compare', 'Possible errors, 12 months', `/api/compare/findings?from=${yearAgo}&to=${last}`),
    get('Receivables', 'Receivables aging', '/api/reports/ar-aging'),
    get('Receivables', 'Tenant statements, all, a month', `/api/statements/batch?start=${last}&end=${eom}`),
    get('Receivables', 'Tenant statement emails, all, a month', `/api/statements/packet?start=${last}&end=${eom}`),
    get('Reports', 'Property financials, all, a month and year to date', `/api/reports/financials?from=${last}&to=${eom}`),
    get('Reports', 'Property income by month, all', `/api/reports/income-statement-12mo?through=${month}`),
    get('Reports', 'Cash activity, all, a year', `/api/reports/cash-activity?from=${yearAgo}&to=${eom}`),
    get('Reports', 'Unbilled lease check', '/api/reports/billing-gaps'),
    get('Reports', 'QuickBooks IIF, one property, one month', `/api/exports/qb-iif?property_id=${s.property(1)}&year=${last.slice(0, 4)}&month=${Number(last.slice(5, 7))}`),
    get('Reports', 'CAM pool, one property', `/api/cam/pool?property_id=${s.property(1)}&year=${lastYear}`),
    { group: 'Reports', name: 'CAM reconciliation, one lease', call: { path: '/api/cam/calculate', body: { lease_id: s.lease(5), reconciliation_year: Number(lastYear) } } },
    { group: 'Paste or upload', name: 'Chart of accounts IIF (400 accounts), preview', call: { path: `/api/gl/entities/${c1}/accounts/qb-iif`, body: { iif } } },
    { group: 'Paste or upload', name: 'Opening trial balance CSV, preview', call: { path: `/api/gl/entities/${c1}/opening-balance`, body: { csv: tb(addDays(s.months[0], -1)), start_date: s.months[0] } }, status: 0 },
    { group: 'Paste or upload', name: 'QuickBooks aging CSV, preview', call: { path: '/api/balance-forwards/plan', body: { llc: 'Sample Holdings 001 LLC', as_of: eom, csv: aging, file_name: 'aging.csv' } }, status: 0 },
    { group: 'Paste or upload', name: 'Lease PDF, 40 pages', call: { path: '/api/intake/lease', body: { filename: 'lease.pdf', pdfBase64: pdf, unit_id: (await sb.pg.query<{ id: string }>(`SELECT id FROM units LIMIT 1`)).rows[0].id, mode: 'abstract' }, env: { ANTHROPIC_API_KEY: 'invented', CONFIDENTIAL_TERMS: 'zzinvented' } }, status: 0 },
    { group: 'Receivables', name: 'Post receivables, one accrual company, preview', call: { path: `/api/gl/entities/${c1}/ar/run`, body: { through: eom } } },
    { group: 'Receivables', name: 'Post receivables, one accrual company, post', call: hashed(`/api/gl/entities/${c1}/ar/run`, { through: eom }), status: 201 },
    { group: 'Receivables', name: 'Post receivables, one cash company, preview', call: { path: `/api/gl/entities/${c2}/ar/run`, body: { through: eom } } },
    { group: 'Bank', name: 'Match a month, preview', call: { path: `/api/banking/accounts/${s.bank(5)}/matches/auto`, body: {} } },
    { group: 'Bank', name: 'Match a month, apply', call: hashed(`/api/banking/accounts/${s.bank(5)}/matches/auto`, {}), status: 201 },
    { group: 'Bank', name: 'Import a month (CSV, 45 lines), preview again', call: { path: importTo(s.bank(1)), body: monthFile } },
    { group: 'Bank', name: 'Import a month (CSV, 45 lines), apply', call: hashed(importTo(s.bank(1)), monthFile), status: 201 },
    { group: 'Bank', name: 'First import, a year (CSV, 500 lines), preview again', call: { path: importTo(fresh), body: yearFile } },
    { group: 'Bank', name: 'First import, a year (CSV, 500 lines), apply', call: hashed(importTo(fresh), yearFile), status: 201 },
    { group: 'Scheduled', name: 'Critical dates', call: { path: '/api/cron/critical-dates-alerts', body: {}, cron: true, env: { CRIT_ALERT_RECIPIENTS: 'a@example.com' } } },
    { group: 'Scheduled', name: 'Maintenance schedules', call: { path: '/api/cron/maintenance-schedules', body: {}, cron: true } },
    { group: 'Scheduled', name: 'Delinquency check, late fees off', call: { path: '/api/cron/delinquency-check', body: {}, cron: true } },
    { group: 'Scheduled', name: 'Delinquency check, late fees on, first run of the month', before: RECENT_PAYMENT, call: { path: '/api/cron/delinquency-check', body: {}, cron: true, env: { LATE_FEES_ENABLED: 'true' } }, check: async (reply) => {
      const late = Math.floor(size.tenants / 4)
      expect(reply).toMatchObject({ late_fees_posted: late, delinquent_count: late })
      expect((await sb.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM charges WHERE type = 'late_fee'`)).rows[0].n).toBe(late)
    } },
    { group: 'Scheduled', name: 'Monthly billing, preview', call: { path: '/api/cron/monthly-billing?dryRun=1', body: {}, cron: true } },
    { group: 'Scheduled', name: 'Monthly billing, first run', call: { path: '/api/cron/monthly-billing', body: {}, cron: true, env: stripe } },
    { group: 'Scheduled', name: 'Monthly billing, run again', call: { path: '/api/cron/monthly-billing', body: {}, cron: true, env: stripe } },
    { group: 'Scheduled', name: 'Monthly billing, autopay batch of 8', before: `UPDATE leases SET autopay_enabled = TRUE, autopay_payment_method_id = 'pm_sample'`, call: { path: '/api/cron/monthly-billing', body: {}, cron: true, env: stripe }, check: async (reply) => {
      const { rows: [n] } = await sb.pg.query<{ all: number; unfinished: number }>(`SELECT count(*)::int AS all, count(*) FILTER (WHERE stripe_payment_intent_id IS NULL)::int AS unfinished FROM payments WHERE autopay_period IS NOT NULL`)
      expect(n.unfinished).toBe(0) // no reservation left without its debit
      expect(n.all).toBeGreaterThan(0)
      expect((reply as { remaining: number }).remaining).toBe(size.tenants - n.all)
    } },
  ]
}
