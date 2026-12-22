// Matching bank lines to the books. FINANCIAL-DECISION CODE (refute-gated). Pure: no database.
//
// A wrong automatic match is far worse than one left for a person, so `certain` is not a score: it is
// a short list of patterns, each needing an exact amount, evidence beyond the amount, and no rival on
// either side. Everything else is a suggestion with a confidence of at most 90, for a person to
// confirm. No tolerance on amounts anywhere: a cent off is a hint, never a match.
import { checkNumberIn, daysBetween } from './bank-import'
import { formatCents } from './gl'

export type BankLine = { id: string; posted_date: string; amount_cents: number; description: string; check_number: string | null }
export type OpenItem = {
  id: string
  /** ledger: a line on this bank's own account. opening: outstanding at the start. undeposited: a tenant payment not yet in a deposit. */
  source: 'ledger' | 'opening' | 'undeposited'
  date: string
  amount_cents: number
  description: string
  party: string | null
  method: string | null
  check_number: string | null
  /** The undeposited total brought in with the opening balance; deposits may take part of it. */
  can_split: boolean
}
export type Suggestion = {
  transaction_ids: string[]
  item_ids: string[]
  /** deposit: confirming it posts the entry that moves the payments out of Undeposited Funds. */
  kind: 'match' | 'deposit'
  confidence: number
  certain: boolean
  reason: string
  /** How many other ledger lines fit the amount about as well. */
  rivals: number
}
export type MatchResult = { certain: Suggestion[]; suggestions: Suggestion[]; hints: Record<string, string> }

// ── Reading descriptions ──────────────────────────────────────────────────────────────────────
// Words banks and bookkeepers add that name nobody.
const NOISE = new Set(('ach debit credit cr dr pos purchase payment payments pmt pymt pymnt paymt online web bill bills billpay pay paid ppd ccd ctx tel corp corporation inc llc lp ltd co company the of and orig '
  + 'name id des indn sec entry descr trn transfer xfer trsf wire in out zelle from to for check chk ck cheque checks no num number deposit deposits dep mobile remote counter branch teller customer '
  + 'recurring deposited ref trace type withdrawal wd electronic elec direct external vendor autopay auto stripe payout usd return returned item items nsf chargeback reversal rejected '
  + 'jan feb mar apr may jun jul aug sep sept oct nov dec january february march april june july august september october november december voided void').split(' '))
export const nameWords = (s: string) => s.toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/\d/.test(w) && !NOISE.has(w))

/**
 * strong: two name words side by side in both (or a one-word name in full). conflict: both name
 * somebody and share no word. The last word of a bank description may be cut short.
 */
export function nameEvidence(bankText: string, bookText: string): 'strong' | 'weak' | 'none' | 'conflict' {
  const b = nameWords(bankText)
  const p = nameWords(bookText)
  if (!b.length || !p.length) return 'none'
  const like = (i: number, w: string) => b[i] === w || (i === b.length - 1 && b[i].length >= 3 && w.startsWith(b[i]))
  if (p.length === 1) return b.some((w) => w === p[0] && w.length >= 4) ? (b.length === 1 || b[0] === p[0] ? 'strong' : 'weak') : b.some((_w, i) => like(i, p[0])) ? 'weak' : 'conflict'
  for (let i = 0; i + 1 < b.length; i++) {
    for (let j = 0; j + 1 < p.length; j++) {
      if ((b[i] === p[j] && like(i + 1, p[j + 1])) || (b[i] === p[j + 1] && b[i + 1] === p[j])) return 'strong'
    }
  }
  return b.some((_w, i) => p.some((w) => like(i, w))) ? 'weak' : 'conflict'
}

export type LineClass = 'fee' | 'interest' | 'loan' | 'return' | 'transfer' | null
export function classifyLine(l: Pick<BankLine, 'description' | 'amount_cents'>): LineClass {
  const s = l.description.toLowerCase()
  if (l.amount_cents > 0 && /\bstripe\b/.test(s)) return null // a payout, whatever else it is called
  if (/\b(fee|fees|service charge|svc chg|srvchg|analysis charge|maintenance charge)\b/.test(s)) return 'fee'
  if (/\b(returned|return|nsf|chargeback|chgbk|rejected|insufficient)\b/.test(s)) return 'return'
  if (l.amount_cents > 0 && /\binterest\b/.test(s)) return 'interest'
  if (l.amount_cents < 0 && /\b(loan|mortgage|mtg|note pmt)\b/.test(s)) return 'loan'
  if (/\b(transfer|xfer|owner draw|distribution|contribution)\b/.test(s)) return 'transfer'
  return null
}
const isStripe = (s: string) => /\bstripe\b/i.test(s)
const isDepositText = (s: string) => /\b(deposit|dep|counter credit|lockbox)\b/i.test(s)

const itemCheck = (i: OpenItem) => (i.source === 'undeposited' ? null : i.check_number ?? checkNumberIn(i.description))
const bookText = (i: OpenItem) => i.party ?? i.description
const who = (i: OpenItem) => i.party ?? i.description
const money = (c: number) => `$${formatCents(Math.abs(c)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
const days = (n: number) => (n === 0 ? 'the same day' : `${Math.abs(n)} day${Math.abs(n) === 1 ? '' : 's'} ${n > 0 ? 'after' : 'before'}`)

/** Same digits in a different order: 1253.00 typed for 1235.00. */
export function digitsSwapped(a: number, b: number): boolean {
  if (a === b || Math.sign(a) !== Math.sign(b)) return false
  const d = (n: number) => String(Math.abs(n)).split('').sort().join('')
  return String(Math.abs(a)).length === String(Math.abs(b)).length && d(a) === d(b)
}

// ── Which payments make up a deposit? ─────────────────────────────────────────────────────────
export const MAX_SUBSET = 24
/**
 * Subsets of `cents` that sum to `target`: up to `stop` of them, as index lists. Meets in the middle,
 * so 24 payments cost two lists of 4,096 sums. Callers pass at most MAX_SUBSET amounts.
 */
export function subsetsWithSum(cents: number[], target: number, stop = 2): number[][] {
  if (cents.length > MAX_SUBSET) throw new Error('too many amounts to search')
  const half = cents.length >> 1
  const sums = (from: number, to: number) => {
    const out = [0]
    for (let i = from; i < to; i++) { const n = out.length; for (let k = 0; k < n; k++) out.push(out[k] + cents[i]) }
    return out // out[mask] = the sum of the chosen bits
  }
  const left = sums(0, half)
  const right = sums(half, cents.length)
  const at = new Map<number, number[]>()
  left.forEach((s, mask) => { const a = at.get(s); if (a) { if (a.length < stop) a.push(mask) } else at.set(s, [mask]) })
  const found: number[][] = []
  for (let r = 0; r < right.length; r++) {
    for (const l of at.get(target - right[r]) ?? []) {
      if (l === 0 && r === 0) continue
      const pick: number[] = []
      for (let i = 0; i < cents.length; i++) if (i < half ? (l >> i) & 1 : (r >> (i - half)) & 1) pick.push(i)
      found.push(pick)
      if (found.length >= stop) return found
    }
  }
  return found
}

// ── Matching ──────────────────────────────────────────────────────────────────────────────────
const byDate = <T extends { id: string }>(date: (x: T) => string) => (a: T, b: T) => (date(a) < date(b) ? -1 : date(a) > date(b) ? 1 : a.id < b.id ? -1 : 1)
/** A rival this much further away in time is not a rival (last month's identical payment). */
const CLEAR_GAP = 15

export function matchBank(bankLines: BankLine[], openItems: OpenItem[]): MatchResult {
  const lines = [...bankLines].sort(byDate((l) => l.posted_date))
  const items = [...openItems].sort(byDate((i) => i.date))
  const linesAt = new Map<number, BankLine[]>()
  const itemsAt = new Map<number, OpenItem[]>()
  const add = <T>(m: Map<number, T[]>, k: number, v: T) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]) }
  for (const l of lines) add(linesAt, l.amount_cents, l)
  for (const i of items) add(itemsAt, i.amount_cents, i)

  const gap = (l: BankLine, i: OpenItem) => daysBetween(i.date, l.posted_date)
  /** Could this pair be the same money at all? Checks may clear months later; nothing clears long before it is written. */
  const possible = (l: BankLine, i: OpenItem) => {
    const g = gap(l, i)
    if (g < -10 || g > (i.source === 'opening' ? 400 : 200)) return false
    // Card and ACH payments taken online arrive in Stripe payouts, and nothing else does.
    if (i.source === 'undeposited' && i.method && isStripe(l.description) !== (i.method === 'ach_stripe')) return false
    const c = itemCheck(i)
    return !(l.check_number && c && l.check_number !== c)
  }
  const candidates = (l: BankLine) => (itemsAt.get(l.amount_cents) ?? []).filter((i) => possible(l, i))
  const claimants = (i: OpenItem) => (linesAt.get(i.amount_cents) ?? []).filter((l) => possible(l, i))

  const usedLines = new Set<string>()
  const usedItems = new Set<string>()
  const certain: Suggestion[] = []
  const accept = (l: BankLine, picked: OpenItem[], confidence: number, reason: string) => {
    usedLines.add(l.id)
    for (const i of picked) usedItems.add(i.id)
    certain.push({ transaction_ids: [l.id], item_ids: picked.map((i) => i.id), kind: picked[0].source === 'undeposited' ? 'deposit' : 'match', confidence, certain: true, reason, rivals: 0 })
  }

  // The other payments that could be in the same deposit as l: same channel, received by then.
  const depositPool = (l: BankLine) => {
    const stripe = isStripe(l.description)
    return items.filter((i) => i.source === 'undeposited' && !usedItems.has(i.id) && !i.can_split && (stripe ? i.method === 'ach_stripe' : i.method !== 'ach_stripe')
      && gap(l, i) >= -1 && gap(l, i) <= 45)
  }

  // Judged against every open line, taken or not: a rival does not stop being one because it matched first.
  for (const l of lines) {
    const cand = candidates(l)
    // 1. Same check number, same amount, neither number used twice.
    const byCheck = l.check_number ? cand.filter((i) => itemCheck(i) === l.check_number) : []
    if (byCheck.length === 1) {
      const i = byCheck[0]
      const sameNo = (n: string) => lines.filter((x) => x.check_number === n).length === 1 && items.filter((x) => itemCheck(x) === n).length === 1
      if (l.amount_cents < 0 && gap(l, i) >= -3 && sameNo(l.check_number as string)) accept(l, [i], 99, `Check ${l.check_number} for ${money(l.amount_cents)}, ${days(gap(l, i))} it was written`)
      continue
    }
    if (l.check_number) continue
    const words = nameWords(l.description)
    const cls = classifyLine(l)
    for (const i of cand) {
      if (i.can_split || itemCheck(i) || i.source === 'opening') continue
      const g = gap(l, i)
      const clear = (other: number) => Math.abs(other) >= Math.abs(g) + CLEAR_GAP
      // Same amount, but plainly somebody else's, or naming nobody when this line names the right one: not a rival.
      const named = words.length > 0
      const alone = cand.every((o) => o === i || clear(gap(l, o)) || nameEvidence(l.description, bookText(o)) === 'conflict')
        && claimants(i).every((o) => o === l || clear(gap(o, i)) || nameEvidence(o.description, bookText(i)) === 'conflict' || (named && !nameWords(o.description).length))
      if (!alone) continue
      // 2. The bank names the same payer or payee, within a week after it was recorded, and no other line
      // of that amount is near. An entry dated after the bank line may belong to a line still to come.
      if (words.length && g >= 0 && g <= 7 && cls !== 'return' && nameEvidence(l.description, bookText(i)) === 'strong') {
        accept(l, [i], 97, `Same name and amount (${who(i)}), ${days(g)} it was recorded, and no other line like it`)
        break
      }
      // 3. A returned payment the books already record as returned.
      if (cls === 'return' && l.amount_cents < 0 && i.source === 'undeposited' && !words.length && Math.abs(g) <= 7 && cand.length === 1 && claimants(i).length === 1) {
        accept(l, [i], 95, `Returned payment of ${money(l.amount_cents)} (${who(i)}), recorded as returned ${g === 0 ? 'the same day' : `${Math.abs(g)} days apart`}`)
        break
      }
    }
  }

  // 4. Deposits, oldest first: exactly one set of payments fits, and it is everything received up to its last day.
  for (const l of lines) {
    if (usedLines.has(l.id) || l.amount_cents <= 0 || nameWords(l.description).length || classifyLine(l) || !(isDepositText(l.description) || isStripe(l.description))) continue
    const pool = depositPool(l)
    if (!pool.length || pool.length > MAX_SUBSET || pool.some((i) => i.amount_cents < 0)) continue
    const paper = !isStripe(l.description)
    if (items.some((i) => i.can_split) || candidates(l).some((i) => i.source !== 'undeposited')) continue
    if ((linesAt.get(l.amount_cents) ?? []).some((o) => o !== l && Math.abs(daysBetween(o.posted_date, l.posted_date)) < CLEAR_GAP)) continue
    const found = subsetsWithSum(pool.map((i) => i.amount_cents), l.amount_cents)
    if (found.length !== 1) continue
    const picked = found[0].map((k) => pool[k])
    const last = picked[picked.length - 1].date
    const g = daysBetween(last, l.posted_date)
    // A payment older than the usual deposit run was probably missed for a reason.
    if (g < 0 || g > 5 || gap(l, picked[0]) > 10 || (paper && picked.some((i) => i.method !== 'check'))) continue
    if (pool.some((i) => i.date <= last && !picked.includes(i) && (!paper || i.method === 'check'))) continue
    // A payment missing from the books can be impersonated by a recorded one of the same amount. So no
    // amount here may be common: not twice in the deposit, nor on another payment received by then, nor
    // on a bank line of its own. A payment received within a day may belong to the next deposit, so for
    // those a later payment of the same amount counts too.
    const alike = (i: OpenItem) => (itemsAt.get(i.amount_cents) ?? []).some((o) => o !== i && o.source === 'undeposited' && gap(l, o) <= 45 && gap(l, o) >= (gap(l, i) <= 1 ? -45 : -1))
      || (linesAt.get(i.amount_cents) ?? []).some((o) => o !== l && Math.abs(daysBetween(o.posted_date, l.posted_date)) < CLEAR_GAP)
    if (picked.some(alike) || (picked.length === 1 && l.amount_cents % 100 === 0)) continue
    accept(l, picked, picked.length === 1 ? 94 : 96, picked.length === 1
      ? `The only undeposited payment of ${money(l.amount_cents)} (${who(picked[0])}), received ${days(-g)} the deposit`
      : `${picked.length} payments add up to ${money(l.amount_cents)} exactly: everything received through ${last}, and no other combination fits`)
  }

  // ── Suggestions for a person ──
  const suggestions: Suggestion[] = []
  const hints: Record<string, string> = {}
  const left = items.filter((i) => !usedItems.has(i.id))
  const offered = new Set<string>()
  for (const l of lines) {
    if (usedLines.has(l.id)) continue
    const cls = classifyLine(l)
    const singles = candidates(l).filter((i) => !usedItems.has(i.id) && !(i.source === 'undeposited' && i.can_split)).map((i) => {
      const g = gap(l, i)
      const name = nameEvidence(l.description, bookText(i))
      const c = itemCheck(i)
      let score = 55 + (name === 'strong' ? 25 : name === 'weak' ? 10 : name === 'conflict' ? -30 : 0)
      score += g >= -3 && g <= 7 ? 10 : Math.abs(g) > 45 ? -15 : Math.abs(g) > 20 ? -5 : 0
      if (l.check_number && c === l.check_number) score += 35
      if ((cls === 'fee' || cls === 'interest') && name !== 'strong') score -= 20
      return { i, g, name, score }
    }).sort((a, b) => b.score - a.score || Math.abs(a.g) - Math.abs(b.g) || (a.i.id < b.i.id ? -1 : 1))
    if (singles.length) {
      const best = singles[0]
      const rivals = singles.filter((s) => s !== best && s.score >= best.score - 10).length
      const why = [
        l.check_number && itemCheck(best.i) === l.check_number ? `Same check number and amount` : 'Same amount',
        best.name === 'strong' ? 'same name' : best.name === 'conflict' ? 'but a different name' : null,
        `${days(best.g)} ${who(best.i)} was recorded`,
        rivals ? `${rivals} other line${rivals === 1 ? '' : 's'} could fit too` : null,
      ].filter(Boolean).join(', ')
      suggestions.push({ transaction_ids: [l.id], item_ids: [best.i.id], kind: best.i.source === 'undeposited' ? 'deposit' : 'match', certain: false, reason: why, rivals,
        confidence: Math.max(10, Math.min(90, best.score - Math.min(30, rivals * 15))) })
      offered.add(best.i.id)
      continue
    }
    const group = l.amount_cents > 0 && !left.some((i) => i.can_split) ? groupFor(l, depositPool(l), 'payments received') : null
    const own = group ?? groupFor(l, left.filter((i) => i.source !== 'undeposited' && Math.sign(i.amount_cents) === Math.sign(l.amount_cents) && !itemCheck(i) && gap(l, i) >= -3 && gap(l, i) <= 30), 'ledger lines')
    if (own) { suggestions.push(own); for (const id of own.item_ids) offered.add(id); continue }
    const hint = hintFor(l, left, cls, gap)
    if (hint) hints[l.id] = hint
  }

  function groupFor(l: BankLine, all: OpenItem[], what: string): Suggestion | null {
    // Nearest first when there are too many to search; more than one answer is no answer.
    const pool = [...all].sort((a, b) => Math.abs(gap(l, a)) - Math.abs(gap(l, b)) || (a.id < b.id ? -1 : 1)).slice(0, MAX_SUBSET)
    if (pool.length < 2) return null
    if (what === 'payments received') {
      // The usual deposit is everything on hand, so try that before any other combination.
      const paper = !isStripe(l.description)
      const usual = all.filter((i) => i.amount_cents > 0 && (!paper || i.method === 'check') && gap(l, i) >= 0)
      for (const last of [...new Set(usual.map((i) => i.date))].sort().reverse()) {
        const picked = usual.filter((i) => i.date <= last)
        if (picked.length > 1 && picked.reduce((s, i) => s + i.amount_cents, 0) === l.amount_cents) {
          return { transaction_ids: [l.id], item_ids: picked.map((i) => i.id), kind: 'deposit', certain: false, rivals: 0, confidence: 85,
            reason: `Everything received and not yet deposited through ${last}: ${picked.length} payments, ${money(l.amount_cents)}` }
        }
      }
    }
    const found = subsetsWithSum(pool.map((i) => i.amount_cents), l.amount_cents)
    if (!found.length || found[0].length > 15) return null
    const picked = found[0].map((k) => pool[k]).sort(byDate((i) => i.date))
    const names = picked.every((i) => nameEvidence(l.description, bookText(i)) === 'strong')
    const unique = found.length === 1 && all.length <= MAX_SUBSET
    return { transaction_ids: [l.id], item_ids: picked.map((i) => i.id), kind: picked[0].source === 'undeposited' ? 'deposit' : 'match', certain: false, rivals: unique ? 0 : 1,
      confidence: unique ? (names || what === 'payments received' ? 80 : 60) : 35,
      reason: `${picked.length} ${what} add up to ${money(l.amount_cents)}${unique ? '' : ', but other combinations do too'}` }
  }

  // Several bank lines for one ledger line: always for a person.
  const spoken = new Set(suggestions.flatMap((s) => s.transaction_ids))
  for (const i of left) {
    if (i.source === 'undeposited' || offered.has(i.id) || itemCheck(i)) continue
    const pool = lines.filter((l) => !usedLines.has(l.id) && !spoken.has(l.id) && !l.check_number && Math.sign(l.amount_cents) === Math.sign(i.amount_cents) && Math.abs(l.amount_cents) < Math.abs(i.amount_cents)
      && gap(l, i) >= -3 && gap(l, i) <= 10).slice(0, MAX_SUBSET)
    if (pool.length < 2) continue
    const found = subsetsWithSum(pool.map((l) => l.amount_cents), i.amount_cents)
    if (found.length !== 1 || found[0].length > 4) continue
    const picked = found[0].map((k) => pool[k])
    const names = picked.every((l) => nameEvidence(l.description, bookText(i)) === 'strong')
    suggestions.push({ transaction_ids: picked.map((l) => l.id), item_ids: [i.id], kind: 'match', certain: false, rivals: 0, confidence: names ? 75 : 50,
      reason: `${picked.length} bank lines add up to ${who(i)}, ${money(i.amount_cents)}` })
    for (const l of picked) { spoken.add(l.id); delete hints[l.id] }
  }
  return { certain, suggestions, hints }
}

function hintFor(l: BankLine, items: OpenItem[], cls: LineClass, gap: (l: BankLine, i: OpenItem) => number): string | null {
  if (l.check_number) {
    const same = items.find((i) => itemCheck(i) === l.check_number)
    if (same && same.amount_cents !== l.amount_cents) {
      return `Check ${l.check_number} is ${money(l.amount_cents)} at the bank but ${money(same.amount_cents)} in the books${digitsSwapped(l.amount_cents, same.amount_cents) ? ' (the digits look swapped)' : ''}. Correct the entry, then match it.`
    }
  }
  const near = items.filter((i) => !i.can_split && Math.abs(gap(l, i)) <= 10 && digitsSwapped(l.amount_cents, i.amount_cents))
  if (near.length === 1 && nameEvidence(l.description, bookText(near[0])) !== 'conflict') {
    return `${who(near[0])} is ${money(near[0].amount_cents)} in the books and ${money(l.amount_cents)} at the bank; the digits look swapped. Correct the entry, then match it.`
  }
  if (cls === 'return' && l.amount_cents < 0) {
    return 'This looks like a returned payment. Record the return on the tenant\'s payment, post it to the ledger, then match it here.'
  }
  return null
}

// ── Saved rules: suggest the accounts for a line the books do not have ────────────────────────
export type RuleLine =
  | { account_id: string; method: 'fixed'; cents: number; memo?: string | null }
  /** What is left after the other lines; at most one. */
  | { account_id: string; method: 'remainder'; memo?: string | null }
  /** Interest on what is owed: annual_rate_ppm 62500 is 6.25%. */
  | { account_id: string; method: 'interest'; annual_rate_ppm: number; day_count: '30/360' | 'actual/360' | 'actual/365'; loan_account_id: string; memo?: string | null }
export type BankRule = { id: string; name: string; match_text: string; direction: 'in' | 'out'; memo: string; lines: RuleLine[]; is_active: boolean }
/** net_cents: debits positive, as the entry will post them. */
export type PostingLine = { account_id: string; net_cents: number; memo: string | null }
export type RuleSuggestion = { rule_id: string; name: string; memo: string; lines: PostingLine[] } | { rule_id: string; name: string; problem: string }

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** One month's interest in cents, rounded half up. Actual day counts use the days of the month before the payment. */
export function monthlyInterest(owedCents: number, ratePpm: number, dayCount: '30/360' | 'actual/360' | 'actual/365', paymentDate: string): number {
  const [y, m] = paymentDate.split('-').map(Number)
  const n = dayCount === '30/360' ? 30 : new Date(Date.UTC(y, m - 1, 0)).getUTCDate()
  const top = BigInt(owedCents) * BigInt(ratePpm) * BigInt(n)
  const bottom = 1_000_000n * (dayCount === 'actual/365' ? 365n : 360n)
  return Number((2n * top + bottom) / (2n * bottom))
}

export function matchingRule(line: BankLine, rules: BankRule[]): BankRule | null {
  const text = ` ${flat(line.description)} `
  return rules.filter((r) => r.is_active && (r.direction === 'in') === (line.amount_cents > 0) && flat(r.match_text) !== '' && text.includes(flat(r.match_text)))
    .sort((a, b) => flat(b.match_text).length - flat(a.match_text).length || (a.id < b.id ? -1 : 1))[0] ?? null
}

/** owed: what each loan account owes before the payment, in cents. */
export function applyRule(rule: BankRule, line: BankLine, owed: Record<string, number>): RuleSuggestion {
  const total = Math.abs(line.amount_cents)
  const head = { rule_id: rule.id, name: rule.name }
  const parts: { l: RuleLine; cents: number | null }[] = []
  for (const l of rule.lines) {
    if (l.method !== 'interest') { parts.push({ l, cents: l.method === 'fixed' ? l.cents : null }); continue }
    const balance = owed[l.loan_account_id]
    if (balance === undefined || balance <= 0) return { ...head, problem: 'The loan shows nothing owed in the books, so the interest cannot be worked out.' }
    parts.push({ l, cents: monthlyInterest(balance, l.annual_rate_ppm, l.day_count, line.posted_date) })
  }
  const known = parts.reduce((s, p) => s + (p.cents ?? 0), 0)
  const rest = parts.filter((p) => p.cents === null)
  if (rest.length > 1 || (rest.length === 0 && known !== total)) return { ...head, problem: `The saved split adds up to ${money(known)}, but this line is ${money(total)}.` }
  if (rest.length === 1) {
    if (total - known <= 0) return { ...head, problem: `The saved split already uses ${money(known)} of this ${money(total)} line, leaving nothing for the last account.` }
    rest[0].cents = total - known
  }
  // Money out debits the other side; money in credits it.
  const sign = line.amount_cents < 0 ? 1 : -1
  return { ...head, memo: rule.memo, lines: parts.filter((p) => p.cents !== 0).map((p) => ({ account_id: p.l.account_id, net_cents: sign * (p.cents as number), memo: p.l.memo?.trim() || null })) }
}
