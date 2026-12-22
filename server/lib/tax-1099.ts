// 1099 data for the CPA (never a filing): which vendors were paid enough, in which box, and what is missing.
//
// Rules and sources (read December 2026, checked again by the reviewer on December 22, 2026):
//   * Thresholds. Forms 1099-NEC box 1 and 1099-MISC box 1 (rents): $600 for payments through 2025; $2,000 for 2026
//     (P.L. 119-21, tax years beginning after 2025, then indexed yearly); $2,100 for 2027.
//       IRS Instructions for Forms 1099-MISC and 1099-NEC (Rev. 12/2026): https://www.irs.gov/instructions/i1099mec
//       IRS Publication 15 (2027), What's New ("For 2027, the threshold ... is $2,100"): https://www.irs.gov/publications/p15
//   * Gross proceeds paid to an attorney (1099-MISC box 10, section 6045(f)) stay at $600: the same instructions still
//     say "Enter gross proceeds of $600 or more paid to an attorney in connection with legal services".
//   * Payments by credit card, payment card or third-party network are left out: the card company or network reports
//     them on Form 1099-K (same instructions).
//   * Corporations, LLCs taxed as corporations and tax-exempt organizations are left out, except payments for legal
//     services: "The exemption from reporting payments made to corporations does not apply to payments for legal services."
//   * Rent paid to a real estate agent or property manager is not reported by the payer (same instructions, box 1):
//     code those lines "Not reported".
//   * A form is also due, whatever the amount, when backup withholding was taken; the app does not record withholding.
//   * One company paying another's bill (0051). The payer for reporting is whoever makes the payment, if it performs
//     "management or oversight functions in connection with the payment" or has "a significant economic interest in the
//     payment"; only writing checks at another's direction is not oversight, and then the company whose bill it was
//     reports. When both qualify, the one closest to the vendor reports unless they agree otherwise in writing.
//       26 CFR 1.6041-1(e): https://www.law.cornell.edu/cfr/text/26/1.6041-1
//       Same instructions, "Payments made on behalf of another person": https://www.irs.gov/instructions/i1099mec
//     Which applies is a fact the app does not have, so a person picks once for the year (tax_1099_choices): 'paid' (the company whose
//     bank account it left) or 'owed' (the company whose bill it was). One choice for every company, or a payment is
//     reported twice or by nobody. Every amount it moves is noted on its row.
// Amounts count on the date paid. Each company is treated as a separate payer.
import { z } from 'zod'
import { TAX_BOXES } from './ap'

export type TaxBox = 'nec' | 'rent' | 'attorney_gross' | 'none' | 'undecided'
export const REPORTED_BOXES = ['nec', 'rent', 'attorney_gross'] as const
type ReportedBox = (typeof REPORTED_BOXES)[number]

const INDEXED: Record<number, number> = { 2026: 2_000_00, 2027: 2_100_00 }
const LAST_PUBLISHED = 2027
export const ATTORNEY_GROSS_THRESHOLD_CENTS = 600_00

/** confirmed = false: the IRS figure for that year was not known when this was written; the last known one is used. */
export function thresholds(year: number): { nec: number; rent: number; attorney_gross: number; confirmed: boolean } {
  const general = year <= 2025 ? 600_00 : INDEXED[Math.min(year, LAST_PUBLISHED)]
  return { nec: general, rent: general, attorney_gross: ATTORNEY_GROSS_THRESHOLD_CENTS, confirmed: year <= LAST_PUBLISHED }
}

/** The December 2026 revision of Form 1099-NEC calls its first box 1a. */
export function boxLabel(box: TaxBox, year: number): { form: string; box: string; name: string } {
  switch (box) {
    case 'nec': return { form: '1099-NEC', box: year >= 2026 ? '1a' : '1', name: 'Services' }
    case 'rent': return { form: '1099-MISC', box: '1', name: 'Rents' }
    case 'attorney_gross': return { form: '1099-MISC', box: '10', name: 'Gross proceeds to an attorney' }
    case 'none': return { form: '', box: '', name: 'Not reported' }
    case 'undecided': return { form: '', box: '', name: 'No box chosen' }
  }
}

/** entity_id owes the bill; payer_entity_id is set when another company paid it. */
export type TaxPaymentRow = { payment_id: string; entity_id: string; payer_entity_id?: string | null; vendor_id: string; payment_date: string; method: string; amount_cents: number; box: TaxBox; cents: number }
export type TaxVendor = {
  id: string; name: string; legal_name: string | null; address: string | null; tax_classification: string | null
  is_attorney: boolean; tin_last4: string | null; w9_received_on: string | null
}
export type TaxEntity = { id: string; name: string; ledger_start_date: string | null }

const CARD_METHODS = new Set(['credit_card', 'payment_network'])
const CORPORATE = new Set(['c_corp', 's_corp', 'llc_corp', 'exempt'])

/** Corporations and exempt organizations are not reported, except for legal services. */
export function isExempt(v: Pick<TaxVendor, 'tax_classification' | 'is_attorney'>, box: TaxBox): boolean {
  if (!CORPORATE.has(v.tax_classification ?? '')) return false
  return !(v.is_attorney && box !== 'rent' && box !== 'none')
}

/**
 * One payment's cash by box. A vendor credit coded to another box than the bill it paid can leave a box negative
 * while money went out; the shortfall is taken from the other boxes, so a payment never reports more than was paid.
 */
export function cashByBox(rows: Pick<TaxPaymentRow, 'box' | 'cents'>[]): Map<TaxBox, number> {
  const by = new Map<TaxBox, number>()
  for (const r of rows) {
    if (!Number.isSafeInteger(r.cents)) throw new Error('1099 data: an amount is not whole cents')
    by.set(r.box, (by.get(r.box) ?? 0) + r.cents)
  }
  const total = [...by.values()].reduce((s, c) => s + c, 0)
  const sign = total < 0 ? -1 : 1
  let short = 0
  for (const [b, c] of by) {
    if (c * sign < 0) { short += Math.abs(c); by.set(b, 0) }
  }
  for (const b of ['none', 'undecided', 'nec', 'rent', 'attorney_gross'] as TaxBox[]) {
    const have = Math.abs(by.get(b) ?? 0)
    const take = Math.min(have, short)
    if (take) { by.set(b, sign * (have - take)); short -= take }
  }
  return new Map([...by].filter(([, c]) => c !== 0))
}

export type Tax1099Row = {
  entity_id: string; entity_name: string; vendor_id: string; vendor_name: string; legal_name: string | null; address: string | null
  tax_classification: string | null; is_attorney: boolean; tin_last4: string | null; has_w9: boolean
  box: TaxBox; form: string; box_number: string; box_name: string
  amount_cents: number; threshold_cents: number | null
  status: 'report' | 'below' | 'exempt' | 'not_reported' | 'choose_box'
  missing: string[]
  notes: string[]
}
export type Tax1099 = {
  year: number; thresholds: ReturnType<typeof thresholds>; rows: Tax1099Row[]
  card: { entity_id: string; entity_name: string; vendor_id: string; vendor_name: string; amount_cents: number }[]
  missing_w9: { vendor_id: string; vendor_name: string; missing: string[]; paid_cents: number; report: boolean }[]
  warnings: string[]
  /** Which company reports a bill one company paid for another, and whether there are any to count (for the company shown). */
  affiliates: { basis: AffiliateBasis; any: boolean }
}

export type AffiliateBasis = 'paid' | 'owed'
export type LateVoid = { entity_id: string; payer_entity_id?: string | null; vendor_id: string; payment_date: string; void_date: string; amount_cents: number }

/**
 * Until a person chooses for the year: the company that owed the bill. A sister company whose account was used neither
 * oversees the work nor loses a lien if it goes unpaid, which is what 1.6041-1(e)(1) asks of someone paying for another
 * (examples 3, 6 and 10: the one who only pays does not report). The expense and the work are the owing company's too.
 */
export const DEFAULT_AFFILIATE_BASIS: AffiliateBasis = 'owed'

/**
 * `entityId` limits what comes back to one company; the note about a vendor's total across companies still counts all
 * of them. `lateVoids`: payments of the year voided after it ended, already absent from `payments`.
 */
export function build1099(year: number, payments: TaxPaymentRow[], vendors: TaxVendor[], entities: TaxEntity[], opts: { entityId?: string; lateVoids?: LateVoid[]; affiliateBasis?: AffiliateBasis } = {}): Tax1099 {
  const basis = opts.affiliateBasis ?? DEFAULT_AFFILIATE_BASIS
  const filer = (p: { entity_id: string; payer_entity_id?: string | null }) => (basis === 'paid' && p.payer_entity_id ? p.payer_entity_id : p.entity_id)
  const wanted = (id: string) => !opts.entityId || id === opts.entityId
  const limit = thresholds(year)
  const vendorById = new Map(vendors.map((v) => [v.id, v]))
  const entityById = new Map(entities.map((e) => [e.id, e]))
  const byPayment = new Map<string, TaxPaymentRow[]>()
  for (const p of payments) {
    const rows = byPayment.get(p.payment_id)
    if (rows) rows.push(p)
    else byPayment.set(p.payment_id, [p])
  }

  const sums = new Map<string, { entity: TaxEntity; vendor: TaxVendor; box: TaxBox; cents: number; other: Map<string, number> }>()
  const cards = new Map<string, { entity: TaxEntity; vendor: TaxVendor; cents: number }>()
  // Looking at one company: what its bills, or its bank account, paid that is counted under another.
  const elsewhere = new Map<string, { owes: string; payer: string; cents: number }>()
  let anyAffiliate = false
  for (const rows of byPayment.values()) {
    const p = rows[0]
    const vendor = vendorById.get(p.vendor_id)
    const entity = entityById.get(filer(p))
    const other = p.payer_entity_id ? entityById.get(basis === 'paid' ? p.entity_id : p.payer_entity_id) : undefined
    if (!vendor || !entity || (p.payer_entity_id && !other)) throw new Error(`1099 data: payment ${p.payment_id} names a vendor or company that was not loaded`)
    if (!p.payment_date.startsWith(`${year}-`)) throw new Error(`1099 data: payment ${p.payment_id} is not in ${year}`)
    if (p.payer_entity_id && other && (wanted(p.entity_id) || wanted(p.payer_entity_id))) {
      anyAffiliate = true
      if (!wanted(entity.id)) {
        const [owes, payer] = basis === 'paid' ? [other.name, entity.name] : [entity.name, other.name]
        const x = elsewhere.get(`${owes}|${payer}`) ?? { owes, payer, cents: 0 }
        x.cents += p.amount_cents
        elsewhere.set(`${owes}|${payer}`, x)
      }
    }
    const cash = cashByBox(rows)
    if ([...cash.values()].reduce((s, c) => s + c, 0) !== p.amount_cents) throw new Error(`1099 data: payment ${p.payment_id} does not add up`)
    if (CARD_METHODS.has(p.method)) {
      const k = `${entity.id}|${vendor.id}`
      const c = cards.get(k) ?? { entity, vendor, cents: 0 }
      c.cents += p.amount_cents
      cards.set(k, c)
      continue
    }
    for (const [box, cents] of cash) {
      const k = `${entity.id}|${vendor.id}|${box}`
      const s = sums.get(k) ?? { entity, vendor, box, cents: 0, other: new Map<string, number>() }
      s.cents += cents
      if (other) s.other.set(other.name, (s.other.get(other.name) ?? 0) + cents)
      sums.set(k, s)
    }
  }

  // The same vendor can be under the line at each company but over it in total; whether companies are one payer
  // (for example LLCs disregarded into one owner) is the CPA's call, so it is pointed out rather than decided.
  const across = new Map<string, number>()
  for (const s of sums.values()) if (s.cents > 0) across.set(`${s.vendor.id}|${s.box}`, (across.get(`${s.vendor.id}|${s.box}`) ?? 0) + s.cents)

  const missingOf = (v: TaxVendor) => [
    ...(v.w9_received_on ? [] : ['W-9']),
    ...(v.tin_last4 ? [] : ['taxpayer id digits']),
    ...(v.tax_classification ? [] : ['tax classification']),
  ]
  const rows: Tax1099Row[] = []
  for (const { entity, vendor, box, cents, other } of sums.values()) {
    if (cents === 0 || !wanted(entity.id)) continue
    const threshold = box === 'none' || box === 'undecided' ? null : limit[box satisfies ReportedBox]
    const status: Tax1099Row['status'] = box === 'none' ? 'not_reported' : isExempt(vendor, box) ? 'exempt'
      : threshold === null ? 'choose_box' : cents >= threshold ? 'report' : 'below'
    const notes: string[] = []
    if (box === 'attorney_gross' && !vendor.is_attorney) notes.push('Coded as attorney proceeds, but the vendor is not marked as an attorney')
    if (status === 'below' && threshold !== null && (across.get(`${vendor.id}|${box}`) ?? 0) >= threshold) notes.push('Over the limit when all companies are added together; ask the CPA')
    for (const [name, c] of other) notes.push(basis === 'paid' ? `Includes $${dollars(c)} paid for ${name}` : `Includes $${dollars(c)} paid by ${name}`)
    if (cents < 0) notes.push('Refunds were larger than payments this year')
    const l = boxLabel(box, year)
    rows.push({
      entity_id: entity.id, entity_name: entity.name, vendor_id: vendor.id, vendor_name: vendor.name, legal_name: vendor.legal_name, address: vendor.address,
      tax_classification: vendor.tax_classification, is_attorney: vendor.is_attorney, tin_last4: vendor.tin_last4, has_w9: !!vendor.w9_received_on,
      box, form: l.form, box_number: l.box, box_name: l.name, amount_cents: cents, threshold_cents: threshold, status,
      missing: status === 'exempt' || status === 'not_reported' ? [] : missingOf(vendor), notes,
    })
  }
  const order = ['report', 'choose_box', 'below', 'exempt', 'not_reported']
  rows.sort((a, b) => a.entity_name.localeCompare(b.entity_name) || order.indexOf(a.status) - order.indexOf(b.status) || a.vendor_name.localeCompare(b.vendor_name) || a.box.localeCompare(b.box))

  const missing = new Map<string, Tax1099['missing_w9'][number]>()
  for (const r of rows) {
    // An exemption claimed without a W-9 on file is worth asking about too.
    const need = r.status === 'not_reported' ? [] : r.status === 'exempt' ? (r.has_w9 ? [] : ['W-9']) : r.missing
    if (!need.length) continue
    const m = missing.get(r.vendor_id) ?? { vendor_id: r.vendor_id, vendor_name: r.vendor_name, missing: [], paid_cents: 0, report: false }
    m.missing = [...new Set([...m.missing, ...need])]
    m.paid_cents += r.amount_cents
    m.report ||= r.status === 'report'
    missing.set(r.vendor_id, m)
  }

  const warnings: string[] = []
  if (!limit.confirmed) warnings.push(`The IRS limit for ${year} was not published when this was set up; the ${LAST_PUBLISHED} limit is used. Ask the CPA for the ${year} figure.`)
  for (const e of entities.filter((x) => wanted(x.id))) {
    if (e.ledger_start_date && e.ledger_start_date > `${year}-01-01`) warnings.push(`${e.name}: payments before ${e.ledger_start_date} are in QuickBooks, not here.`)
  }
  if (rows.some((r) => r.notes.some((n) => n.startsWith('Includes $')))) {
    warnings.push(basis === 'paid'
      ? 'Some bills were paid by another company. They are counted under the company that paid. That is right when it manages or oversees the payment; if it only sent the money, the company that owed the bill reports it. Ask the CPA.'
      : 'Some bills were paid by another company. They are counted under the company that owed the bill. If the company that paid manages or oversees these payments, it reports them instead. Ask the CPA.')
  }
  for (const x of elsewhere.values()) {
    warnings.push(basis === 'paid' ? `$${dollars(x.cents)} of bills ${x.owes} owed was paid by ${x.payer} and is counted there, not here.` : `$${dollars(x.cents)} ${x.payer} paid was for bills of ${x.owes} and is counted there, not here.`)
  }
  const undecided = rows.filter((r) => r.status === 'choose_box').length
  if (undecided) warnings.push(`${undecided} vendor total${undecided === 1 ? ' has' : 's have'} no 1099 box chosen.`)
  for (const v of opts.lateVoids ?? []) {
    if (!wanted(filer(v))) continue
    warnings.push(`${entityById.get(filer(v))?.name ?? 'A company'}: a payment of $${dollars(v.amount_cents).replace(/\B(?=(\d{3})+\.)/g, ',')} to ${vendorById.get(v.vendor_id)?.name ?? 'a vendor'} on ${v.payment_date} was voided on ${v.void_date}. If a 1099 for ${year} was already sent, ask the CPA about a corrected form.`)
  }
  return {
    year, thresholds: limit, rows,
    card: [...cards.values()].filter((c) => wanted(c.entity.id)).map((c) => ({ entity_id: c.entity.id, entity_name: c.entity.name, vendor_id: c.vendor.id, vendor_name: c.vendor.name, amount_cents: c.cents }))
      .sort((a, b) => a.entity_name.localeCompare(b.entity_name) || a.vendor_name.localeCompare(b.vendor_name)),
    missing_w9: [...missing.values()].sort((a, b) => Number(b.report) - Number(a.report) || a.vendor_name.localeCompare(b.vendor_name)),
    warnings, affiliates: { basis, any: anyAffiliate },
  }
}

const STATUS_WORDS: Record<Tax1099Row['status'], string> = {
  report: 'At or over the limit', below: 'Under the limit', exempt: 'Exempt', not_reported: 'Not reported', choose_box: 'Choose a box',
}
const dollars = (cents: number) => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`
/** Quotes a field; text that a spreadsheet would run as a formula is neutralised. */
const cell = (v: string) => {
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function csv1099(t: Tax1099): string {
  const lines = [['Tax year', 'Company', 'Vendor', 'Legal name', 'Address', 'Form', 'Box', 'Description', 'Amount paid', 'Limit', 'Status', 'Tax classification', 'Attorney', 'Taxpayer id last 4', 'W-9 on file', 'Missing', 'Notes'].join(',')]
  for (const r of t.rows) {
    lines.push([
      String(t.year), cell(r.entity_name), cell(r.vendor_name), cell(r.legal_name ?? ''), cell(r.address ?? ''), r.form, r.box_number, cell(r.box_name),
      dollars(r.amount_cents), r.threshold_cents === null ? '' : dollars(r.threshold_cents), STATUS_WORDS[r.status], (r.tax_classification ?? '').replace(/_/g, ' '),
      r.is_attorney ? 'yes' : 'no', r.tin_last4 ?? '', r.has_w9 ? 'yes' : 'no', cell(r.missing.join('; ')), cell(r.notes.join('; ')),
    ].join(','))
  }
  for (const c of t.card) {
    lines.push([String(t.year), cell(c.entity_name), cell(c.vendor_name), '', '', '', '', 'Paid by card or payment network (others report it on 1099-K)', dollars(c.amount_cents), '', 'Not reported', '', '', '', '', '', ''].join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

export const TaxYearSchema = z.coerce.number().int().min(2020).max(2100)
export const TaxBoxSetSchema = z.object({ line_ids: z.array(z.string().uuid()).min(1).max(500), box: z.enum(TAX_BOXES) }).strict()
export const AffiliateBasisSchema = z.enum(['paid', 'owed'])
export const AffiliateChoiceSchema = z.object({ year: TaxYearSchema, basis: AffiliateBasisSchema }).strict()
