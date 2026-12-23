// Possible errors in the app's own ledger. FINANCIAL-DECISION CODE (refute-gated), read-only.
// Imported QuickBooks journals and rebuilt books have only names and memos to go by; the app knows more. This
// gives the detectors the vendor, the lease and the document behind each entry, and asks about bills and monthly
// items from the bills themselves, so a memo such as "Payment (wire)" is never taken for a name.
import { POSTGREST_MAX_ROWS, fetchAllPages } from './postgrest-paging'
import { monthEnd } from './compare'
import type { getDb } from '../db/client'
import { addDays, detect, monthOf, named, type BookEntry, type Books, type Finding } from './rebuild'

type Db = ReturnType<typeof getDb>
export type LedgerEntry = { id: string; entity_id: string; entry_date: string; memo: string; source: string; reverses_entry_id: string | null }
export type LedgerLine = { id: string; entry_id: string; account_id: string; debit_cents: number; credit_cents: number; memo: string | null }
export type AppBill = {
  id: string; entity_id: string; vendor_id: string; kind: 'bill' | 'credit'; bill_number: string; bill_date: string; memo: string | null; total_cents: number
  lines: { account_id: string; amount_cents: number; memo: string | null; property_id: string | null }[]
  /** Its live entry in the ledger, when there is one. */
  entry_id: string | null
  paid: boolean
}
export type AppRecords = {
  from: string; to: string
  entities: { id: string; name: string; accounting_basis: string }[]
  accounts: { id: string; entity_id: string; qb_name: string; account_type: string }[]
  entries: LedgerEntry[]; lines: LedgerLine[]
  vendors: { id: string; name: string }[]
  /** Approved and not void, from a year before `from`, so the usual pattern is known. */
  bills: AppBill[]
  documents: { entry_id: string; doc_type: string; doc_id: string }[]
  /** Vendor of each bill payment. */
  payees: Map<string, string>
  /** Both entries of every void or reversal. */
  undone: string[]
  /** Tenant entries: the lease for a charge, null for payments and cash-basis allocations. */
  tenant: Map<string, { lease_id: string; name: string } | null>
  leases: { id: string; start_date: string; end_date: string }[]
  affiliates: Map<string, string>
  /** "company|YYYY-MM" of every month with imported bank lines. */
  banked: Set<string>
  /** Bank lines nobody has matched yet. */
  waiting: { entity_id: string; date: string; cents: number; text: string }[]
}

const DAY = 86_400_000
const usd = (c: number) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`
const apart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
/** "UTL-202611" and "UTL-202612" have one shape; "Statement 11/14" has another. */
const shape = (s: string) => s.toUpperCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()

/**
 * One vendor bill entered twice. The database already refuses the same number twice for one vendor, so what gets
 * through is a second number for the same bill, or the same vendor saved under two names.
 */
export function billsEnteredTwice(r: Pick<AppRecords, 'bills' | 'vendors' | 'from' | 'to'>): Omit<Finding, 'id'>[] {
  const out: Omit<Finding, 'id'>[] = []
  const vendor = new Map(r.vendors.map((v) => [v.id, v.name]))
  const live = r.bills.filter((b) => b.kind === 'bill').sort((a, b) => (a.bill_date + a.id < b.bill_date + b.id ? -1 : 1))
  const groups = new Map<string, AppBill[]>()
  for (const b of live) { const k = `${b.entity_id}|${b.total_cents}`; groups.set(k, [...(groups.get(k) ?? []), b]) }
  const words = (b: AppBill) => [b.memo, ...b.lines.map((l) => l.memo)].filter(Boolean).join(' ')
  const places = (b: AppBill) => new Set(b.lines.flatMap((l) => (l.property_id ? [l.property_id] : [])))
  for (const g of groups.values()) {
    const used = new Set<AppBill>()
    for (let j = 1; j < g.length; j++) for (let i = j - 1; i >= 0; i--) {
      const [a, b] = [g[i], g[j]]
      if (used.has(a) || used.has(b) || b.bill_date < r.from || b.bill_date > r.to || apart(a.bill_date, b.bill_date) > 31) continue
      const [pa, pb] = [places(a), places(b)]
      if (pa.size && pb.size && ![...pa].some((p) => pb.has(p))) continue // one bill per building
      // Different numbers in the wording mean different suites, meters or service periods.
      const [da, db] = [a, b].map((x) => (words(x).match(/\d+/g) ?? []).join())
      if (da && db && da !== db) continue
      if (r.bills.some((c) => c.kind === 'credit' && c.entity_id === b.entity_id && c.vendor_id === b.vendor_id && c.total_cents === b.total_cents && c.bill_date >= a.bill_date && apart(c.bill_date, b.bill_date) <= 90)) continue // already credited
      let confidence = 0
      let why = ''
      const [na, nb] = [vendor.get(a.vendor_id) ?? '', vendor.get(b.vendor_id) ?? '']
      if (a.vendor_id !== b.vendor_id) {
        if (key(a.bill_number) !== key(b.bill_number) || !(named(na, nb) || named(nb, na))) continue
        confidence = 0.9; why = `the same number and amount under two vendor names, ${na} and ${nb}`
      } else {
        const others = live.filter((x) => x.entity_id === b.entity_id && x.vendor_id === b.vendor_id && x !== a && x !== b)
        const perMonth = new Map<string, number>()
        for (const x of others) perMonth.set(monthOf(x.bill_date), (perMonth.get(monthOf(x.bill_date)) ?? 0) + 1)
        // Bills once a month, and this month twice. A bill that is never the same twice makes an equal amount telling.
        const monthly = perMonth.size >= 3 && [...perMonth.values()].filter((n) => n === 1).length >= perMonth.size * 0.8 && monthOf(a.bill_date) === monthOf(b.bill_date)
        const varies = new Set(others.map((x) => x.total_cents)).size > others.length / 2
        const alike = shape(a.bill_number) === shape(b.bill_number)
        if (monthly && varies) { confidence = alike ? 0.7 : 0.9; why = `this vendor bills once a month and never the same amount, and ${monthOf(b.bill_date)} has two for exactly this much` }
        else if (monthly && !alike) { confidence = 0.75; why = `this vendor bills once a month, and the two numbers are of different kinds` }
        else if (!alike && a.bill_date === b.bill_date) { confidence = 0.7; why = 'the same date and amount, with numbers of different kinds' }
        else continue
      }
      used.add(b)
      out.push({
        detector: 'duplicate_bill', company: b.entity_id, month: monthOf(b.bill_date), entries: [a, b].flatMap((x) => (x.entry_id ? [x.entry_id] : [])), subject: `${nb} ${a.bill_number} ${b.bill_number}`, amount_cents: b.total_cents, confidence,
        explanation: `${nb} may be entered twice for ${usd(b.total_cents)}: bill ${a.bill_number} dated ${a.bill_date} and bill ${b.bill_number} dated ${b.bill_date}. Why: ${why}.`,
        proposed: null, needs: `both bills side by side; if they are one, void the second on the Bills page${a.paid && b.paid ? ' and ask the vendor for the second payment back' : ''}`,
      })
    }
  }
  return out
}

/** The app's records in the shape the detectors read. */
export function appBooks(r: AppRecords): Books {
  const account = new Map(r.accounts.map((a) => [a.id, a.qb_name]))
  const vendor = new Map(r.vendors.map((v) => [v.id, v.name]))
  const doc = new Map(r.documents.map((d) => [d.entry_id, d]))
  const bill = new Map(r.bills.map((b) => [b.id, b]))
  const lines = new Map<string, LedgerLine[]>()
  for (const l of r.lines) { const x = lines.get(l.entry_id); if (x) x.push(l); else lines.set(l.entry_id, [l]) }
  const entries = r.entries.filter((e) => e.source !== 'opening_balance').map((e): BookEntry => {
    const d = doc.get(e.id)
    const base = { id: e.id, company: e.entity_id, date: e.entry_date, memo: e.memo, lines: (lines.get(e.id) ?? []).map((l) => ({ account: account.get(l.account_id) ?? '', debit_cents: Number(l.debit_cents), credit_cents: Number(l.credit_cents), ...(l.memo ? { memo: l.memo } : {}) })) }
    if (r.tenant.has(e.id)) {
      const t = r.tenant.get(e.id)
      return t ? { ...base, name: t.name, party: `lease:${t.lease_id}` } : { ...base, fromBills: true } // a late or missing payment is on the receivables page, not a bookkeeping error
    }
    const other = r.affiliates.get(e.id)
    if (d?.doc_type === 'bill' || d?.doc_type === 'bill_payment') {
      const v = d.doc_type === 'bill' ? bill.get(d.doc_id)?.vendor_id : r.payees.get(d.doc_id)
      const about = bill.get(d.doc_id)?.memo
      return { ...base, ...(about ? { memo: `${e.memo}: ${about}` } : {}), type: d.doc_type === 'bill' ? 'Bill' : 'Bill Pmt', num: bill.get(d.doc_id)?.bill_number, name: v && vendor.get(v), ...(v ? { party: `vendor:${v}` } : {}), ...(other ? { counterparty: other } : {}), fromBills: true }
    }
    // Entries typed by hand or made from a bank line: a vendor when the memo names exactly one, else the memo's first words.
    const hits = r.vendors.filter((v) => named(v.name, e.memo))
    const v = hits.length === 1 ? hits[0] : undefined
    return { ...base, name: v?.name ?? e.memo.split(/[:,#\d]/)[0].trim(), ...(v ? { party: `vendor:${v.id}` } : {}), ...(other ? { counterparty: other } : {}), ...(d?.doc_type === 'bank_item' ? { fromBank: true } : {}) }
  })
  return {
    companies: r.entities.map((e) => ({
      id: e.id, name: e.name, aliases: [], basis: e.accounting_basis as 'accrual' | 'cash', from: r.from.slice(0, 7), through: r.to.slice(0, 7), capitalize_over_cents: 500_000,
      accounts: r.accounts.filter((a) => a.entity_id === e.id).map((a) => ({ name: a.qb_name, type: a.account_type as Books['companies'][number]['accounts'][number]['type'] })),
    })),
    entries,
    undone: r.undone,
    // Months are counted by the bill's own date, so paying late, or not yet, is not a missing bill.
    items: r.bills.filter((b) => b.kind === 'bill' && b.bill_date >= r.from && b.bill_date <= r.to).flatMap((b) => {
      const by = new Map<string, number>()
      for (const l of b.lines) by.set(l.account_id, (by.get(l.account_id) ?? 0) + l.amount_cents)
      return [...by].filter(([, n]) => n > 0).map(([a, cents]) => ({ company: b.entity_id, party: `vendor:${b.vendor_id}`, name: vendor.get(b.vendor_id) ?? 'A vendor', account: account.get(a) ?? '', date: b.bill_date, cents }))
    }),
    active: new Map(r.leases.map((l) => [`lease:${l.id}`, { from: l.start_date, to: l.end_date }])),
    banked: r.banked,
    waiting: r.waiting.map((w) => ({ company: w.entity_id, date: w.date, cents: w.cents, text: w.text })),
  }
}

export function appFindings(r: AppRecords): Finding[] {
  const twice = billsEnteredTwice(r).map((f): Finding => ({ ...f, id: `${f.detector}:${f.company}:${f.entries.join('+') || `${f.month}:${f.subject}`}` }))
  return [...twice, ...detect(appBooks(r))].sort((a, b) => (a.company + a.month + a.id < b.company + b.month + b.id ? -1 : 1))
}

/** Reads everything the checks need. Any failed read is an error: a check on half the records is not shown. */
export async function loadAppRecords(db: Db, from: string, toMonth: string): Promise<{ data: AppRecords } | { error: { message: string } }> {
  const to = monthEnd(toMonth)
  const before = addDays(from, -366)
  const pages = <T extends { id: string }>(q: (after: string | null) => PromiseLike<{ data: unknown; error: { message: string } | null }>) => fetchAllPages<T>(q as (after: string | null) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, (x) => x.id)
  type Query = PromiseLike<{ data: unknown; error: { message: string } | null }> & { gt(c: string, v: string): Query; order(c: string): Query; limit(n: number): Query }
  const page = (query: unknown, after: string | null): Query => { const q = query as Query; return (after === null ? q : q.gt('id', after)).order('id').limit(POSTGREST_MAX_ROWS) }
  type Dated = { gl_journal_entries: { entry_date: string } }
  const [entities, accounts, entries, reversals, lines, vendors, bills, billLines, apps, docs, ar, charges, leases, transfers, txns, matches, payments] = await Promise.all([
    db.from('gl_entities').select('id, name, accounting_basis').order('name'),
    pages<AppRecords['accounts'][number]>((a) => page(db.from('gl_accounts').select('id, entity_id, qb_name, account_type'), a)),
    pages<LedgerEntry>((a) => page(db.from('gl_journal_entries').select('id, entity_id, entry_date, memo, source, reverses_entry_id').gte('entry_date', from).lte('entry_date', to), a)),
    // An entry undone after the last month shown is undone all the same.
    pages<{ id: string; reverses_entry_id: string }>((a) => page(db.from('gl_journal_entries').select('id, reverses_entry_id').eq('source', 'reversal').gte('entry_date', from), a)),
    pages<LedgerLine>((a) => page(db.from('gl_journal_lines').select('id, entry_id, account_id, debit_cents, credit_cents, memo, gl_journal_entries!inner(entry_date)').gte('gl_journal_entries.entry_date', from).lte('gl_journal_entries.entry_date', to), a)),
    pages<{ id: string; name: string }>((a) => page(db.from('vendors').select('id, name'), a)),
    pages<Omit<AppBill, 'lines' | 'entry_id' | 'paid'>>((a) => page(db.from('bills').select('id, entity_id, vendor_id, kind, bill_number, bill_date, memo, total_cents').eq('status', 'approved').gte('bill_date', before).lte('bill_date', to), a)),
    pages<{ id: string; bill_id: string } & AppBill['lines'][number]>((a) => page(db.from('bill_lines').select('id, bill_id, account_id, amount_cents, memo, property_id, bills!inner(bill_date)').gte('bills.bill_date', before).lte('bills.bill_date', to), a)),
    pages<{ id: string; bill_id: string }>((a) => page(db.from('bill_payment_applications').select('id, bill_id, bill_payments!inner(status), bills!inner(bill_date)').eq('bill_payments.status', 'posted').gte('bills.bill_date', before).lte('bills.bill_date', to), a)),
    pages<{ id: string; entry_id: string; doc_type: string; doc_id: string; reverses_posting_id: string | null } & Dated>((a) => page(db.from('gl_document_postings').select('id, entry_id, doc_type, doc_id, reverses_posting_id, gl_journal_entries!inner(entry_date)').gte('gl_journal_entries.entry_date', before), a)),
    pages<{ id: string; entry_id: string; kind: string; source_id: string } & Dated>((a) => page(db.from('gl_ar_postings').select('id, entry_id, kind, source_id, gl_journal_entries!inner(entry_date)').gte('gl_journal_entries.entry_date', from), a)),
    pages<{ id: string; lease_id: string }>((a) => page(db.from('charges').select('id, lease_id').gte('charge_date', before).lte('charge_date', to), a)),
    pages<{ id: string; start_date: string; end_date: string; tenants: { name: string } | null }>((a) => page(db.from('leases').select('id, start_date, end_date, tenants(name)'), a)),
    pages<{ id: string; from_entity_id: string | null; to_entity_id: string | null }>((a) => page(db.from('owner_transfers').select('id, from_entity_id, to_entity_id').eq('kind', 'intercompany').gte('transfer_date', before), a)),
    pages<{ id: string; entity_id: string; posted_date: string; amount_cents: number; description: string }>((a) => page(db.from('bank_transactions').select('id, entity_id, posted_date, amount_cents, description').is('removed_at', null).gte('posted_date', from).lte('posted_date', to), a)),
    pages<{ id: string; bank_transaction_id: string }>((a) => page(db.from('bank_match_lines').select('id, bank_transaction_id, bank_transactions!inner(posted_date)').eq('live', true).gte('bank_transactions.posted_date', from).lte('bank_transactions.posted_date', to), a)),
    pages<{ id: string; vendor_id: string; entity_id: string; payer_entity_id: string | null }>((a) => page(db.from('bill_payments').select('id, vendor_id, entity_id, payer_entity_id').gte('posting_date', before), a)),
  ])
  const failed = [entities, accounts, entries, reversals, lines, vendors, bills, billLines, apps, docs, ar, charges, leases, transfers, txns, matches, payments].find((x) => x.error)
  if (failed?.error) return { error: failed.error }

  const cashEntries = await fetchAllPages<{ entry_id: string }>((after) => {
    let q = db.from('gl_ar_cash_entries').select('entry_id')
    if (after !== null) q = q.gt('entry_id', after)
    return q.order('entry_id').limit(POSTGREST_MAX_ROWS)
  }, (x) => x.entry_id)
  if (cashEntries.error) return { error: cashEntries.error }

  const undone = new Set<string>()
  const both = (a: string | undefined, b: string | undefined) => { if (a) undone.add(a); if (b) undone.add(b) }
  for (const x of reversals.data) both(x.id, x.reverses_entry_id)
  const posting = new Map(docs.data.map((d) => [d.id, d]))
  for (const d of docs.data) if (d.reverses_posting_id) both(d.entry_id, posting.get(d.reverses_posting_id)?.entry_id)
  const first = new Map(ar.data.filter((x) => x.kind === 'charge' || x.kind === 'payment').map((x) => [`${x.kind}|${x.source_id}`, x.entry_id]))
  for (const x of ar.data) { const k = /^(charge|payment)_/.exec(x.kind); if (k) both(x.entry_id, first.get(`${k[1]}|${x.source_id}`)) }

  const chargeLease = new Map(charges.data.map((x) => [x.id, x.lease_id]))
  const lease = new Map(leases.data.map((l) => [l.id, l]))
  const tenant: AppRecords['tenant'] = new Map(cashEntries.data.map((x) => [x.entry_id, null]))
  for (const x of ar.data) {
    const l = x.kind === 'charge' ? lease.get(chargeLease.get(x.source_id) ?? '') : undefined
    tenant.set(x.entry_id, l ? { lease_id: l.id, name: l.tenants?.name ?? 'Tenant' } : null)
  }
  const transfer = new Map(transfers.data.map((t) => [t.id, t]))
  const entity = new Map(entries.data.map((e) => [e.id, e.entity_id]))
  const payment = new Map(payments.data.map((p) => [p.id, p]))
  const affiliates = new Map(docs.data.flatMap((d) => {
    const p = d.doc_type === 'bill_payment' ? payment.get(d.doc_id) : undefined
    if (p?.payer_entity_id) return [[d.entry_id, entity.get(d.entry_id) === p.entity_id ? p.payer_entity_id : p.entity_id] as const] // one company paid another's bill
    const t = d.doc_type === 'owner_transfer' ? transfer.get(d.doc_id) : undefined
    const other = t && (entity.get(d.entry_id) === t.from_entity_id ? t.to_entity_id : t.from_entity_id)
    return other ? [[d.entry_id, other] as const] : []
  }))
  const billEntry = new Map(docs.data.filter((d) => d.doc_type === 'bill' && !d.reverses_posting_id && !undone.has(d.entry_id)).map((d) => [d.doc_id, d.entry_id]))
  const paid = new Set(apps.data.map((x) => x.bill_id))
  const ofBill = new Map<string, AppBill['lines']>()
  for (const l of billLines.data) { const x = { account_id: l.account_id, amount_cents: Number(l.amount_cents), memo: l.memo, property_id: l.property_id }; const g = ofBill.get(l.bill_id); if (g) g.push(x); else ofBill.set(l.bill_id, [x]) }
  const matched = new Set(matches.data.map((m) => m.bank_transaction_id))
  return {
    data: {
      from, to, entities: (entities.data ?? []) as AppRecords['entities'], accounts: accounts.data, entries: entries.data, lines: lines.data, vendors: vendors.data,
      bills: bills.data.map((b) => ({ ...b, total_cents: Number(b.total_cents), lines: ofBill.get(b.id) ?? [], entry_id: billEntry.get(b.id) ?? null, paid: paid.has(b.id) })),
      documents: docs.data, payees: new Map(payments.data.map((p) => [p.id, p.vendor_id])), undone: [...undone], tenant, leases: leases.data, affiliates,
      banked: new Set(txns.data.map((t) => `${t.entity_id}|${monthOf(t.posted_date)}`)),
      waiting: txns.data.filter((t) => !matched.has(t.id)).map((t) => ({ entity_id: t.entity_id, date: t.posted_date, cents: Number(t.amount_cents), text: t.description })),
    },
  }
}
