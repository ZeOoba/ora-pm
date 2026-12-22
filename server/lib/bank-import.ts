// Bank statement import: read a CSV, OFX or QFX file into signed lines, and work out which of them
// the account already has. FINANCIAL-DECISION CODE (refute-gated). Nothing here talks to the database.
//
// CSV layouts differ by bank, so the layout is detected and each guess that the file itself does not
// prove becomes a question; the route imports nothing until a person has confirmed those.
import { isRealIsoDate } from './gl'

export const MAX_STATEMENT_CHARS = 5_000_000
export const MAX_STATEMENT_LINES = 10_000
/** The longest gap between two exports' dates for the same transaction (pending, then posted). */
export const DATE_SHIFT_DAYS = 5

export type StatementLine = {
  /** Position in the file, from 0; decisions about a line use it. */
  index: number
  posted_date: string
  /** Money in is positive, money out is negative. */
  amount_cents: number
  description: string
  check_number: string | null
  /** The bank's own id (OFX FITID), hashed by hashRefs before it is stored. */
  bank_ref: string | null
}
export type DateFormat = 'MDY' | 'DMY' | 'YMD'
export type CsvMapping = {
  /** Rows before the first transaction, header included. */
  skip_rows: number
  date: number
  date_format: DateFormat
  description: number[]
  amount: number | null
  /** For one amount column: does a positive number mean money in, or money out? */
  positive_is: 'in' | 'out'
  debit: number | null
  credit: number | null
  /** A column saying DEBIT / CREDIT when amounts carry no sign. */
  direction: number | null
  check_number: number | null
  balance: number | null
  status: number | null
}
export type StatementFile = {
  format: 'csv' | 'ofx'
  lines: StatementLine[]
  skipped: { row: number; reason: string }[]
  /** Problems that stop the import. */
  errors: string[]
  warnings: string[]
  /** What a person must confirm before a CSV is imported. */
  questions: string[]
  ending_balance_cents: number | null
  ending_balance_date: string | null
  csv: { mapping: CsvMapping; signature: string; columns: string[]; sample: string[][] } | null
}

const dayNo = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000
export const daysBetween = (a: string, b: string) => dayNo(b) - dayNo(a)

// ── Cells ─────────────────────────────────────────────────────────────────────────────────────
/** Exact signed cents from a bank's amount cell; null when it is not an amount. Never rounds. */
export function parseBankAmount(raw: string): number | null {
  let s = raw.trim().replace(/[\u2212\u2013]/g, '-').replace(/\s+/g, ' ')
  if (!s) return null
  let sign = 1
  const suffix = /^(.*?)\s*(CR|DR)$/i.exec(s)
  if (suffix) {
    s = suffix[1]
    if (/^[-(]|-$/.test(s)) return null // a minus sign and a CR or DR can contradict each other
    if (suffix[2].toUpperCase() === 'DR') sign = -1
  }
  if (/^\(.*\)$/.test(s)) { sign = -sign; s = s.slice(1, -1).trim() }
  if (s.endsWith('-')) { sign = -sign; s = s.slice(0, -1).trim() }
  s = s.replace(/^([+-]?)\s*\$\s*/, '$1')
  if (s.startsWith('-')) { sign = -sign; s = s.slice(1).trim() } else if (s.startsWith('+')) s = s.slice(1).trim()
  const m = /^(\d{1,12}|\d{1,3}(?:,\d{3}){1,4})?(?:\.(\d{1,2}))?$/.exec(s.replace(/^\$\s*/, ''))
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  const cents = Number((m[1] ?? '0').replace(/,/g, '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
  return cents === 0 ? 0 : sign * cents
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
/** ISO date from a bank's date cell, or null. Month names are read whatever the format. */
export function parseBankDate(raw: string, format: DateFormat): string | null {
  const s = raw.trim().replace(/[T ]\d{1,2}:\d{2}.*$/, '')
  const iso = (y: string, m: string | number, d: string) => {
    const out = `${y.length === 2 ? `20${y}` : y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}`
    return isRealIsoDate(out) ? out : null
  }
  let m = /^([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})$/.exec(s)
  if (m) return iso(m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, m[2])
  m = /^(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ](\d{4}|\d{2})$/.exec(s)
  if (m) return iso(m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[1])
  if (format === 'YMD') {
    m = /^(\d{4})(\d{2})(\d{2})$/.exec(s) ?? /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s)
    return m ? iso(m[1], m[2], m[3]) : null
  }
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(s) ?? /^(\d{2})(\d{2})(\d{4})$/.exec(s)
  if (!m) return null
  return format === 'MDY' ? iso(m[3], m[1], m[2]) : iso(m[3], m[2], m[1])
}

/**
 * Keeps only the last four digits of anything long enough to be an account or card number, written with
 * spaces or hyphens or not, and of anything shorter that is labelled as an account.
 */
export function maskNumbers(text: string): string {
  return text.replace(/\d(?:[ -]?\d){11,}|\d(?:-?\d){8,}|\d{8,}/g, (run) => `x${run.replace(/[ -]/g, '').slice(-4)}`)
    .replace(/(\b(?:acct|account|a\/c)\b[^0-9a-z]{0,3}(?:(?:number|num|no|ending(?: in)?)\b[^0-9a-z]{0,3})?)\d{1,3}(\d{4})(?!\d)/gi, '$1x$2')
}
const cleanText = (s: string) => maskNumbers(s.replace(/\s+/g, ' ').trim()).slice(0, 300).trim() || 'No description'

export function cleanCheckNumber(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim().replace(/^#/, '').replace(/^0+/, '')
  return /^[1-9]\d{0,6}$/.test(s) ? s : null
}
/** A check number written into text: "CHECK 1043", "Check #1043", "CK NO 1043". */
export function checkNumberIn(text: string): string | null {
  const m = /\b(?:check|chk|ck|cheque)\s*(?:number|num|no)?\.?\s*#?\s*0*([1-9]\d{1,6})\b/i.exec(text)
  return m ? m[1] : null
}

// ── CSV ───────────────────────────────────────────────────────────────────────────────────────
export function parseDelimited(text: string): { rows: string[][]; unterminated: boolean } {
  const src = text.replace(/^\uFEFF/, '')
  const head = src.split(/\r\n|\r|\n/).slice(0, 30)
  const best = [',', ';', '\t', '|'].map((d) => ({ d, n: head.filter((l) => l.split(d).length > 2).length })).sort((a, b) => b.n - a.n)[0]
  const delim = best.n > 0 ? best.d : ','
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (src[i + 1] === '"') { cell += '"'; i++ } else quoted = false
    } else if (c === '"' && cell.trim() === '') { quoted = true; cell = '' }
    else if (c === delim) { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      row.push(cell); rows.push(row); row = []; cell = ''
    } else cell += c
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return { rows: rows.map((r) => r.map((c) => c.trim())), unterminated: quoted }
}

const NAMES = {
  date: /^(posting date|posted date|posted|post date|date posted|transaction date|trans\.? date|date|effective date|process(ed|ing) date|booking date)$/,
  debit: /^(debits?|debit amount|amount debit|withdrawals?|withdrawal amount|withdrawals? \(-\)|money out|paid out|payments?|checks and debits)$/,
  credit: /^(credits?|credit amount|amount credit|deposits?|deposit amount|deposits? \(\+\)|money in|paid in|deposits and credits)$/,
  amount: /^(amount|transaction amount|trans\.? amount|amount \(usd\)|net amount|amt)$/,
  direction: /^(type|transaction type|trans\.? type|credit\/debit|debit\/credit|dr\/cr|cr\/dr|credit or debit|credit debit indicator|details|indicator)$/,
  balance: /^(balance|running balance|running bal\.?|ledger balance|available balance|account balance)$/,
  check_number: /^(check( or slip)? ?(#|number|no\.?|num)?|cheque number|serial( number)?|check\/serial.*)$/,
  status: /^(status|posting status|transaction status)$/,
  account: /^(account|account (number|no\.?|#|num)|acct\.?( (number|no\.?|#))?)$/,
  description: /^(description|transaction description|payee|name|memo|details|narrative|extended description|bank description|original description|statement description|text|particulars)$/,
} as const
const norm = (s: string) => s.toLowerCase().replace(/[\s_]+/g, ' ').trim()
/** Money in (1) or out (-1) from a type word; null when the words say both, neither or a reversal. */
function directionOf(cell: string): 1 | -1 | null {
  const s = norm(cell)
  if (s === '+') return 1
  if (s === '-') return -1
  if (/\b(return(ed)?|reversal|reversed|refund|correction|adjust\w*|card|received)\b/.test(s)) return null
  const isIn = /\b(credit|cr|c|deposit|dep|dslip|in)\b/.test(s)
  const isOut = /\b(debit|dr|d|withdrawal|wd|payment|out|fee)\b/.test(s) || (/\bcheck\b/.test(s) && !/\b(deposit|dep)\b/.test(s))
  return isIn === isOut ? null : isIn ? 1 : -1
}
/** Which way a description says the money went, when it plainly says. */
function saysDirection(text: string): 1 | -1 | null {
  const isIn = /\b(deposit|credit|interest (paid|earned)|payment (from|received))\b/i.test(text)
  const isOut = /\b(check|debit|fee|withdrawal|purchase|bill ?pay|bill payment|payment to|service charge)\b/i.test(text) && !/\b(refund|reversal)\b/i.test(text)
  return isIn === isOut ? null : isIn ? 1 : -1
}
const NOT_POSTED = /pending|processing|failed|declined|cancell?ed|scheduled|authori[sz]ed/i
const isDateCell = (s: string) => (['MDY', 'DMY', 'YMD'] as const).some((f) => parseBankDate(s, f) !== null)

/** account: the column naming the account. cells: how many cells a row may fill. */
type Detected = { mapping: CsvMapping | null; signature: string; questions: string[]; columns: string[]; account: number | null; cells: number }
const EMPTY_MAPPING: CsvMapping = {
  skip_rows: 1, date: 0, date_format: 'MDY', description: [], amount: null, positive_is: 'in', debit: null, credit: null,
  direction: null, check_number: null, balance: null, status: null,
}

function detectLayout(rows: string[][]): Detected {
  const questions: string[] = []
  // The header is the first row near the top that names a date and an amount.
  const h = rows.slice(0, 30).findIndex((r) => {
    const has = (k: keyof typeof NAMES) => r.some((c) => NAMES[k].test(norm(c)))
    return has('date') && (has('amount') || has('debit') || has('credit'))
  })
  const width = Math.max(0, ...rows.slice(0, 200).map((r) => r.length))
  const m: CsvMapping = { ...EMPTY_MAPPING, skip_rows: 0, date: -1 }
  let columns: string[]
  let signature: string
  let account: number | null = null
  let cells = width
  if (h >= 0) {
    const head = rows[h].map(norm)
    columns = rows[h].map((c, i) => maskNumbers(c) || `Column ${i + 1}`)
    signature = maskNumbers(head.join('|'))
    cells = head.length
    m.skip_rows = h + 1
    const find = (key: keyof typeof NAMES) => head.flatMap((c, i) => (NAMES[key].test(c) ? [i] : []))
    const dates = find('date')
    // The day it posted is the day on the statement; a separate transaction date is earlier.
    m.date = dates.find((i) => /post|process|booking/.test(head[i])) ?? dates[0]
    const [amount, debit, credit] = [find('amount'), find('debit'), find('credit')]
    if (debit.length && credit.length) { m.debit = debit[0]; m.credit = credit[0] } else if (amount.length) m.amount = amount[0]
    else { m.debit = debit[0] ?? null; m.credit = credit[0] ?? null; questions.push('The file has only one of the money in and money out columns.') }
    if (amount.length > 1) questions.push('More than one column looks like the amount.')
    m.balance = find('balance')[0] ?? null
    m.check_number = find('check_number')[0] ?? null
    m.status = find('status')[0] ?? null
    account = find('account')[0] ?? null
    const body = rows.slice(h + 1).filter((r) => isDateCell(r[m.date] ?? ''))
    if (m.amount !== null) {
      m.direction = find('direction').find((i) => body.length > 0 && body.filter((r) => directionOf(r[i] ?? '') !== null).length * 2 >= body.length) ?? null
      // A type word is only needed, and only trusted, when the amounts carry no sign of their own.
      if (m.direction !== null && body.some((r) => (parseBankAmount(r[m.amount as number] ?? '') ?? 0) < 0)) m.direction = null
    }
    m.description = find('description').filter((i) => i !== m.direction)
    if (!m.description.length) questions.push('No column is named as the description.')
  } else {
    // No header: judge each column by what it holds.
    const body = rows.filter((r) => r.some(isDateCell)).slice(0, 200)
    const share = (i: number, ok: (s: string) => boolean) => (body.length ? body.filter((r) => ok(r[i] ?? '')).length / body.length : 0)
    const idx = Array.from({ length: width }, (_, i) => i)
    m.date = idx.find((i) => share(i, isDateCell) > 0.9) ?? -1
    const money = idx.filter((i) => i !== m.date && share(i, (s) => /\.\d{2}\)?-?$/.test(s) && parseBankAmount(s) !== null) > 0.9)
    m.amount = money[0] ?? null
    m.balance = money[1] ?? null
    const text = idx.filter((i) => i !== m.date && !money.includes(i))
      .map((i) => ({ i, len: body.reduce((s, r) => s + (/[A-Za-z]{2}/.test(r[i] ?? '') ? r[i].length : 0), 0) }))
      .filter((x) => x.len > 0).sort((a, b) => b.len - a.len)
    m.description = text.slice(0, 1).map((x) => x.i)
    m.skip_rows = Math.max(0, rows.findIndex((r) => isDateCell(r[m.date] ?? '')))
    columns = idx.map((i) => `Column ${i + 1}`)
    signature = `none|${width}|${m.date}|${m.amount}|${m.description.join('+')}`
    cells = body[0]?.length ?? width
    questions.push('The file has no column names, so the columns were worked out from their contents.')
  }
  if (m.date < 0 || (m.amount === null && m.debit === null && m.credit === null)) return { mapping: null, signature, questions, columns, account, cells }

  // Date order.
  const days = rows.slice(m.skip_rows).map((r) => r[m.date] ?? '').filter(isDateCell)
  const read = (f: DateFormat) => { const d = days.map((c) => parseBankDate(c, f)); return d.length && d.every((x) => x !== null) ? (d as string[]) : null }
  const [mdy, dmy, ymd] = [read('MDY'), read('DMY'), read('YMD')]
  const span = (d: string[]) => { let lo = Infinity, hi = -Infinity; for (const x of d) { const n = dayNo(x); lo = Math.min(lo, n); hi = Math.max(hi, n) } return hi - lo }
  if (ymd) m.date_format = 'YMD'
  else if (mdy && dmy && mdy.join() !== dmy.join()) {
    // Read the wrong way, a month of days turns into a year of months.
    if (span(dmy) > 3 * Math.max(span(mdy), 10)) m.date_format = 'MDY'
    else if (span(mdy) > 3 * Math.max(span(dmy), 10)) m.date_format = 'DMY'
    else questions.push(`Dates like ${days[0]} could be month first or day first.`)
  } else if (dmy && !mdy) m.date_format = 'DMY'
  else if (!mdy && !dmy && days.length) questions.push('The dates are not all in one format.')

  // Sign of a single amount column: a running balance proves it, words such as deposit and check support it, anything else is a question.
  if (m.amount !== null && m.direction === null) {
    const chain = balanceChain(rows, m)
    if (chain === 'flipped') m.positive_is = 'out'
    else if (chain !== 'ok') {
      const body = rows.slice(m.skip_rows).map((r) => ({ sign: Math.sign(parseBankAmount(r[m.amount as number] ?? '') ?? 0), says: saysDirection(m.description.map((i) => r[i] ?? '').join(' ')) })).filter((x) => x.sign !== 0)
      const agree = body.filter((x) => x.says === x.sign).length
      const against = body.filter((x) => x.says === -x.sign).length
      if (new Set(body.map((x) => x.sign)).size < 2) questions.push('Every amount has the same sign, so the file does not show which lines are money in and which are money out.')
      else if (agree <= against) questions.push('The file does not show whether a positive amount is money in or money out.')
    }
  }
  return { mapping: m, signature, questions, columns, account, cells }
}

type Movement = { cents: number } | { error: string } | null
function movement(r: string[], m: CsvMapping): Movement {
  const cell = (i: number | null) => (i === null ? '' : (r[i] ?? '').trim())
  if (m.amount !== null) {
    const raw = cell(m.amount)
    if (!raw) return null
    const n = parseBankAmount(raw)
    if (n === null) return { error: `"${maskNumbers(raw).slice(0, 40)}" is not an amount` }
    if (m.direction !== null) {
      const d = cell(m.direction)
      const way = directionOf(d)
      if (way !== null) return { cents: way * Math.abs(n) }
      return { error: `"${maskNumbers(d).slice(0, 40)}" does not say money in or money out` }
    }
    return { cents: m.positive_is === 'in' ? n : -n }
  }
  const [dRaw, cRaw] = [cell(m.debit), cell(m.credit)]
  if (!dRaw && !cRaw) return null
  const d = dRaw ? parseBankAmount(dRaw) : 0
  const c = cRaw ? parseBankAmount(cRaw) : 0
  if (d === null || c === null) return { error: `"${maskNumbers(d === null ? dRaw : cRaw).slice(0, 40)}" is not an amount` }
  if (d !== 0 && c !== 0) return { error: 'the line has both money in and money out' }
  if (c < 0) return { error: 'the money in column holds a negative amount' }
  // Some banks print withdrawals as negatives in their own column; the column already says "out".
  return { cents: c !== 0 ? c : d === 0 ? 0 : -Math.abs(d) }
}

/** Do the running balances add up with this mapping ('ok'), with the signs swapped ('flipped'), or not at all? */
function balanceChain(rows: string[][], m: CsvMapping): 'ok' | 'flipped' | 'broken' | 'none' {
  if (m.balance === null) return 'none'
  const pts: { b: number; a: number }[] = []
  for (const r of rows.slice(m.skip_rows)) {
    if (!isDateCell(r[m.date] ?? '')) continue
    if (m.status !== null && NOT_POSTED.test(r[m.status] ?? '')) continue
    const mv = movement(r, m)
    const b = parseBankAmount(r[m.balance] ?? '')
    if ((mv && 'error' in mv) || b === null) return 'none'
    pts.push({ b, a: mv?.cents ?? 0 }) // a "Beginning balance" row has a balance and no amount
  }
  if (pts.length < 2) return 'none'
  const holds = (sign: 1 | -1, dir: 1 | -1) => pts.every((p, i) => {
    const prev = pts[i - dir]
    return !prev || p.b === prev.b + sign * p.a
  })
  if (holds(1, 1) || holds(1, -1)) return 'ok'
  return holds(-1, 1) || holds(-1, -1) ? 'flipped' : 'broken'
}

export type SavedLayout = { signature: string; mapping: CsvMapping }
const fail = (out: StatementFile, msg: string) => { if (out.errors.length < 50) out.errors.push(msg) }
const emptyFile = (format: 'csv' | 'ofx'): StatementFile => ({
  format, lines: [], skipped: [], errors: [], warnings: [], questions: [], ending_balance_cents: null, ending_balance_date: null, csv: null,
})
const TOO_LONG = `The file has more than ${MAX_STATEMENT_LINES.toLocaleString('en-US')} lines; export a shorter period.`

export function readCsvStatement(text: string, opts: { last4?: string; mapping?: CsvMapping; saved?: SavedLayout | null } = {}): StatementFile {
  const out = emptyFile('csv')
  const { rows: all, unterminated } = parseDelimited(text)
  if (unterminated) { out.errors.push('A quotation mark is never closed, so part of the file cannot be read.'); return out }
  const rows = all.filter((r) => r.some((c) => c !== ''))
  if (rows.length > MAX_STATEMENT_LINES + 50) { out.errors.push(TOO_LONG); return out }
  const det = detectLayout(rows)
  // The columns are remembered; how many title rows come first is this file's own.
  const saved = opts.saved && opts.saved.signature === det.signature ? { ...opts.saved.mapping, skip_rows: det.mapping?.skip_rows ?? opts.saved.mapping.skip_rows } : null
  const m = opts.mapping ?? saved ?? det.mapping
  if (!opts.mapping && !saved) out.questions = det.questions
  const width = Math.max(0, ...rows.slice(0, 200).map((r) => r.length))
  const used = m ? [m.date, ...m.description, m.amount, m.debit, m.credit, m.direction, m.check_number, m.balance, m.status].filter((i): i is number => i !== null) : []
  if (!m || used.some((i) => i < 0 || i >= width) || (m.amount === null && m.debit === null && m.credit === null)) {
    out.errors.push('No date and amount columns were found. Choose the columns, or export the file again as CSV or OFX.')
    out.csv = { mapping: det.mapping ?? EMPTY_MAPPING, signature: det.signature, columns: det.columns, sample: rows.slice(0, 5).map((r) => r.map(maskNumbers)) }
    return out
  }
  out.csv = { mapping: m, signature: det.signature, columns: det.columns, sample: rows.slice(m.skip_rows, m.skip_rows + 5).map((r) => r.map(maskNumbers)) }

  // One download can hold another company's account, or several accounts.
  if (opts.last4) {
    const ends = new Set<string>()
    const note = (v: string) => { const d = v.replace(/\D/g, ''); if (d.length >= 4) ends.add(d.slice(-4)) }
    if (det.account !== null) for (const r of rows.slice(m.skip_rows)) note(r[det.account] ?? '')
    for (const r of rows.slice(0, m.skip_rows)) {
      const t = /\b(?:account|acct)\.?\s*(?:number|num|no|#|ending(?: in)?)[^0-9a-z]*([\dx*][\dx* -]{3,})/i.exec(r.join(' '))
      if (t) note(t[1])
    }
    ends.delete(opts.last4)
    if (ends.size) out.errors.push(`The file has lines for the account ending ${[...ends].slice(0, 5).join(', ')}, not only ${opts.last4}. Export one account at a time.`)
  }

  const outSigns = new Set(m.debit === null ? [] : rows.slice(m.skip_rows).filter((r) => isDateCell(r[m.date] ?? '')).map((r) => Math.sign(parseBankAmount(r[m.debit as number] ?? '') ?? 0)).filter((n) => n !== 0))
  if (outSigns.size > 1) fail(out, 'The money out column holds both positive and negative amounts, so the file does not show which were refunds. Export the file as OFX, or put the refunds in the money in column.')

  let undated = 0
  const balances: { date: string; cents: number | null }[] = []
  rows.slice(m.skip_rows).forEach((r, i) => {
    const row = i + m.skip_rows + 1
    const rawDate = (r[m.date] ?? '').trim()
    const mv = movement(r, m)
    if (m.status !== null && NOT_POSTED.test(r[m.status] ?? '')) { out.skipped.push({ row, reason: /pending|processing/i.test(r[m.status] ?? '') ? 'still pending at the bank' : 'the bank did not complete it' }); return }
    if (/^(pending|processing)$/i.test(rawDate)) { out.skipped.push({ row, reason: 'still pending at the bank' }); return }
    if (!rawDate && mv && !/\b(total|totals|balance)\b/i.test(r.join(' '))) undated++
    if (!rawDate) { out.skipped.push({ row, reason: mv ? 'no date (a total or a note)' : 'no date or amount' }); return }
    if (!mv) { out.skipped.push({ row, reason: 'no amount' }); return }
    const date = parseBankDate(rawDate, m.date_format)
    if (!date) { fail(out, `Row ${row}: "${maskNumbers(rawDate).slice(0, 40)}" is not a date in the chosen format.`); return }
    if (r.slice(det.cells).some((c) => c !== '')) { fail(out, `Row ${row}: there are more cells than columns, so a comma is probably missing its quotation marks and the amount cannot be trusted.`); return }
    if ('error' in mv) { fail(out, `Row ${row}: ${mv.error}.`); return }
    if (mv.cents === 0) { out.skipped.push({ row, reason: 'zero amount' }); return }
    const rawText = m.description.map((c) => r[c] ?? '').filter((t, k, a) => t !== '' && a.indexOf(t) === k).join(' ')
    out.lines.push({
      index: out.lines.length, posted_date: date, amount_cents: mv.cents, description: cleanText(rawText),
      check_number: (m.check_number !== null ? cleanCheckNumber(r[m.check_number]) : null) ?? (mv.cents < 0 ? checkNumberIn(rawText) : null), bank_ref: null,
    })
    balances.push({ date, cents: m.balance === null ? null : parseBankAmount(r[m.balance] ?? '') })
  })
  if (undated) out.warnings.push(`${undated} row${undated === 1 ? ' has' : 's have'} an amount but no date and ${undated === 1 ? 'was' : 'were'} left out. Check ${undated === 1 ? 'it' : 'them'} against the statement.`)
  if (!out.lines.length && !out.errors.length) out.errors.push('No transactions were found in the file.')
  const chain = balanceChain(rows, m)
  if (chain === 'flipped') fail(out, 'The running balance shows money in and money out are swapped. Change what a positive amount means.')
  if (chain === 'broken') out.warnings.push('The running balance does not add up from line to line, so a line may be missing or out of order.')
  if (chain === 'ok' && balances.length > 1 && balances[0].date !== balances[balances.length - 1].date) {
    const last = balances[0].date < balances[balances.length - 1].date ? balances[balances.length - 1] : balances[0]
    out.ending_balance_cents = last.cents
    out.ending_balance_date = last.date
  }
  return out
}

// ── OFX / QFX ─────────────────────────────────────────────────────────────────────────────────
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' }
const unescapeXml = (s: string) => s.replace(/&(lt|gt|amp|quot|apos|nbsp|#\d{1,6});/g, (_a, n: string) => (n[0] === '#' ? String.fromCodePoint(Math.min(Number(n.slice(1)), 0x10ffff)) : ENTITIES[n]))
/** SGML (OFX 1) leaves out closing tags; a value runs to the next tag or line end in both versions. */
const tag = (block: string, name: string) => { const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block); return (m ? unescapeXml(m[1]).trim() : '') || null }
const ofxDate = (v: string | null) => parseBankDate((v ?? '').slice(0, 8), 'YMD')
const ofxAmount = (v: string | null) => parseBankAmount((v ?? '').replace(/^([+-]?\d*)\.(\d{2})0+$/, '$1.$2'))

export function readOfxStatement(text: string, last4: string): StatementFile {
  const out = emptyFile('ofx')
  const statements = text.split(/<STMTRS>/i).slice(1).map((s) => s.split(/<\/STMTRS>/i)[0])
  if (!statements.length) {
    out.errors.push(/<CCSTMTRS>/i.test(text) ? 'This is a credit card file; only bank accounts can be imported.' : 'No bank statement was found in the file.')
    return out
  }
  const acct = (s: string) => (tag(s.split(/<BANKTRANLIST>/i)[0], 'ACCTID') ?? '').replace(/\D/g, '').slice(-4)
  const mine = statements.filter((s) => acct(s) === last4)
  if (mine.length !== 1) {
    out.errors.push(mine.length ? `The file has more than one statement for the account ending ${last4}.`
      : `The file is for the account ending ${[...new Set(statements.map((s) => acct(s) || '(not given)'))].join(', ')}, not ${last4}.`)
    return out
  }
  const st = mine[0]
  const cur = tag(st, 'CURDEF')
  if (cur && cur.toUpperCase() !== 'USD') out.errors.push(`The file is in ${cur.slice(0, 3)}, not US dollars.`)
  const blocks = st.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>|<\/BANKTRANLIST>|<LEDGERBAL>/i)[0])
  if (blocks.length > MAX_STATEMENT_LINES) { out.errors.push(TOO_LONG); return out }
  blocks.forEach((b, i) => {
    const row = i + 1
    const date = ofxDate(tag(b, 'DTPOSTED'))
    const cents = ofxAmount(tag(b, 'TRNAMT'))
    if (!date || cents === null) { fail(out, `Transaction ${row}: the date or amount cannot be read.`); return }
    if (cents === 0) { out.skipped.push({ row, reason: 'zero amount' }); return }
    if (tag(b, 'CORRECTFITID')) { fail(out, `Transaction ${row}: the bank is correcting an earlier transaction. Export the period as CSV, which shows only the corrected line.`); return }
    const type = (tag(b, 'TRNTYPE') ?? '').toUpperCase()
    if (cents > 0 && /^(DEBIT|CHECK|FEE|SRVCHG|PAYMENT)$/.test(type)) out.warnings.push(`Transaction ${row} is called ${type.toLowerCase()} but is money in; check it against the statement.`)
    const name = tag(b, 'NAME') ?? ''
    const memo = tag(b, 'MEMO') ?? ''
    const rawText = memo.startsWith(name) && memo ? memo : name.includes(memo) ? name || type : `${name} ${memo}`
    out.lines.push({
      index: out.lines.length, posted_date: date, amount_cents: cents, description: cleanText(rawText),
      check_number: cleanCheckNumber(tag(b, 'CHECKNUM')) ?? (cents < 0 ? checkNumberIn(rawText) : null), bank_ref: tag(b, 'FITID'),
    })
  })
  const bal = st.split(/<LEDGERBAL>/i)[1]?.split(/<\/LEDGERBAL>|<AVAILBAL>/i)[0]
  if (bal) {
    const cents = ofxAmount(tag(bal, 'BALAMT'))
    const date = ofxDate(tag(bal, 'DTASOF'))
    if (cents !== null && date) { out.ending_balance_cents = cents; out.ending_balance_date = date }
  }
  if (!out.lines.length && !out.errors.length) out.errors.push('No transactions were found in the file.')
  return out
}

export function readStatement(text: string, opts: { last4: string; mapping?: CsvMapping; saved?: SavedLayout | null }): StatementFile {
  return /<OFX>/i.test(text.slice(0, 5000)) ? readOfxStatement(text, opts.last4) : readCsvStatement(text, opts)
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
/** Replaces each bank id by a hash: some banks build it from the account number. */
export async function hashRefs(accountId: string, lines: StatementLine[]): Promise<StatementLine[]> {
  return Promise.all(lines.map(async (l) => (l.bank_ref ? { ...l, bank_ref: (await sha256Hex(`${accountId}:${l.bank_ref}`)).slice(0, 32) } : l)))
}

// ── Which lines are new? ──────────────────────────────────────────────────────────────────────
export type ExistingLine = Omit<StatementLine, 'index'> & { id: string }
export type LineStatus = 'new' | 'already_imported' | 'possible_duplicate' | 'before_start' | 'future' | 'reconciled'
export type Decision = 'import' | 'skip'
export type PlannedLine = StatementLine & { status: LineStatus; like: { posted_date: string; description: string } | null; decision: Decision | null }
export type ImportPlan = { lines: PlannedLine[]; to_import: StatementLine[]; undecided: number; errors: string[]; warnings: string[] }

/**
 * A statement export lists every transaction of its days, so the account's lines and the file's lines
 * are compared as counts, not as a set: two identical fees on one day are two lines, and seeing both
 * again adds neither.
 *   1. Same bank id and amount within a few days: the same line. Further apart, a person decides.
 *   2. Same date, amount, text and check number, one for one: the same line. If both carry different
 *      bank ids, a person decides.
 *   3. What is left on both sides with the same amount within a few days is probably one line the
 *      bank dated or worded differently (or a CSV and an OFX of the same month): a person decides.
 * Nothing in case 3 is skipped or imported silently.
 */
export function planImport(
  lines: StatementLine[], existing: ExistingLine[],
  ctx: { openingDate: string; frozenThrough: string | null; today: string; decisions?: Record<string, Decision> },
): ImportPlan {
  const like = new Map<number, { e: { posted_date: string; description: string }; sure: boolean }>()
  const free = new Set(existing)
  const take = (l: StatementLine, e: ExistingLine, sure: boolean) => { free.delete(e); like.set(l.index, { e, sure }) }
  const nearest = (l: StatementLine, c: ExistingLine[]): ExistingLine | undefined => [...c].sort((a, b) =>
    Math.abs(daysBetween(l.posted_date, a.posted_date)) - Math.abs(daysBetween(l.posted_date, b.posted_date)) || (a.id < b.id ? -1 : 1))[0]
  const byAmount = new Map<number, ExistingLine[]>()
  for (const e of existing) { const a = byAmount.get(e.amount_cents); if (a) a.push(e); else byAmount.set(e.amount_cents, [e]) }
  const open = (l: StatementLine) => (byAmount.get(l.amount_cents) ?? []).filter((e) => free.has(e))
  const pass = (fn: (l: StatementLine) => void) => { for (const l of lines) if (!like.has(l.index)) fn(l) }

  // Some banks number the lines of each file from 1, or put one id on every line. Such an id says nothing.
  const uses = new Map<string, Set<string>>()
  const note = (side: string, l: Omit<StatementLine, 'index'>) => {
    if (!l.bank_ref) return
    const k = side + l.bank_ref
    const v = JSON.stringify([l.posted_date, l.amount_cents, l.description])
    const u = uses.get(k); if (u) u.add(v); else uses.set(k, new Set([v]))
  }
  for (const l of lines) note('file:', l)
  for (const e of existing) note('here:', e)
  const names = (ref: string | null) => ref !== null && (uses.get(`file:${ref}`)?.size ?? 0) <= 1 && (uses.get(`here:${ref}`)?.size ?? 0) <= 1
  pass((l) => {
    const e = names(l.bank_ref) ? nearest(l, open(l).filter((x) => x.bank_ref === l.bank_ref)) : undefined
    // The same id weeks apart is as likely a number used again as a line the bank redated.
    if (e) take(l, e, Math.abs(daysBetween(l.posted_date, e.posted_date)) <= DATE_SHIFT_DAYS)
  })
  pass((l) => {
    const c = open(l).filter((x) => x.posted_date === l.posted_date && x.description === l.description && x.check_number === l.check_number)
    const same = (x: ExistingLine) => !x.bank_ref || !l.bank_ref || x.bank_ref === l.bank_ref
    const e = c.find(same) ?? c[0]
    if (e) take(l, e, same(e))
  })
  // The file repeating one bank id for one identical line is the file's own duplicate.
  const seen = new Map<string, StatementLine>()
  for (const l of lines) {
    if (!l.bank_ref) continue
    const k = JSON.stringify([l.bank_ref, l.posted_date, l.amount_cents, l.description])
    const first = seen.get(k)
    if (first) { if (!like.has(l.index)) like.set(l.index, { e: first, sure: false }) } else seen.set(k, l)
  }
  const dates = lines.map((l) => l.posted_date).sort()
  const [from, to] = [dates[0], dates[dates.length - 1]]
  pass((l) => {
    const e = nearest(l, open(l).filter((x) => Math.abs(daysBetween(l.posted_date, x.posted_date)) <= DATE_SHIFT_DAYS
      && ((x.posted_date >= from && x.posted_date <= to) || x.description === l.description)))
    if (e) take(l, e, false)
  })

  const plan: ImportPlan = { lines: [], to_import: [], undecided: 0, errors: [], warnings: [] }
  let late = 0
  for (const l of lines) {
    const k = like.get(l.index)
    const frozen = ctx.frozenThrough !== null && l.posted_date <= ctx.frozenThrough
    let status: LineStatus = 'new'
    if (l.posted_date <= ctx.openingDate) status = 'before_start'
    else if (k?.sure) status = 'already_imported'
    else if (l.posted_date > ctx.today) status = 'future'
    else if (k) status = 'possible_duplicate'
    else if (frozen) status = 'reconciled'
    const decision = status === 'possible_duplicate' ? ctx.decisions?.[String(l.index)] ?? null : null
    if (status === 'possible_duplicate' && !decision) plan.undecided++
    if (status === 'reconciled' || (frozen && decision === 'import')) late++
    else if (status === 'new' || decision === 'import') plan.to_import.push(l)
    plan.lines.push({ ...l, status, like: k ? { posted_date: k.e.posted_date, description: k.e.description } : null, decision })
  }
  const count = (s: LineStatus) => plan.lines.filter((l) => l.status === s).length
  if (late) plan.errors.push(`${late} line${late === 1 ? ' is' : 's are'} dated in a reconciled statement (through ${ctx.frozenThrough}) but not in the books. Reopen that reconciliation first.`)
  if (count('before_start')) plan.warnings.push(`${count('before_start')} line(s) are dated on or before the starting balance (${ctx.openingDate}) and are left out.`)
  if (count('future')) plan.warnings.push(`${count('future')} line(s) are dated in the future and are left out.`)
  return plan
}
