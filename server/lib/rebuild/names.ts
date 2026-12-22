// Matching names in papers and bank descriptions. Plain rules, no scoring model.
const STOP = new Set(['llc', 'inc', 'co', 'corp', 'company', 'ltd', 'lp', 'llp', 'the', 'and', 'of', 'services', 'service', 'group', 'holdings', 'partners'])

export const words = (s: string): string[] => s.toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean)
export const nameWords = (s: string): string[] => words(s).filter((w) => w.length > 1 && !STOP.has(w))
export const nameKey = (s: string): string => nameWords(s).join(' ')
/** Invoice numbers as people retype them: "INV-01043", "Inv 1043" and "#1043" are one number. */
export const invoiceKey = (s: string): string => s.toLowerCase().replace(/^(invoice|inv|no|num|#|\W)+/g, '').replace(/[^a-z0-9]/g, '').replace(/^0+/, '')

/** Bank descriptions cut names short, so a word also matches its own first letters (4 or more). */
const same = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)))

/** Is this name in this text? The first distinctive word must be there, and most of them. */
export function named(name: string, text: string): boolean {
  const want = nameWords(name)
  const have = words(text)
  if (!want.length) return false
  const hit = want.filter((w) => have.some((h) => same(w, h)))
  return have.some((h) => same(want[0], h)) && hit.length * 2 > want.length
}

const BANK_WORDS = new Set(['check', 'chk', 'ck', 'deposit', 'wire', 'ach', 'debit', 'credit', 'withdrawal', 'withdraw', 'online', 'payment', 'pmt', 'ref', 'mobile', 'out', 'in', 'outgoing', 'incoming', 'transfer', 'xfer', 'remote', 'counter', 'paid', 'no', 'fed', 'to', 'from'])
/** The text without the bank's own words and numbers: what is left can be a name. */
export const sayNobody = (text: string): string => words(text).filter((w) => !BANK_WORDS.has(w) && !/^\d+$/.test(w)).join(' ')
/** A description that names nobody: "CHECK 1043", "DEPOSIT", "ACH DEBIT 99120". */
export const namesNobody = (text: string): boolean => words(text).every((w) => BANK_WORDS.has(w) || /^\d+$/.test(w))
