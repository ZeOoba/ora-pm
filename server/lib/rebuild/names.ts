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

const initials = (s: string): string => words(s).filter((w) => w.length === 1).join('')
/**
 * Names that are alike but for their single letters ("A B Yard LLC", "C B Yard LLC") are told apart by those letters.
 * Everywhere else letters are left out, because papers write the same name with and without them.
 */
export function tellApart(known: Iterable<string>): { nameKey: (s: string) => string; named: (name: string, text: string) => boolean } {
  const letters = new Map<string, Set<string>>()
  for (const n of known) { const k = nameKey(n); if (!letters.has(k)) letters.set(k, new Set()); letters.get(k)!.add(initials(n)) }
  /** The letters names of this key are told apart by; none when at most one of them has any. */
  const rivals = (s: string) => { const l = [...(letters.get(nameKey(s)) ?? [])].filter(Boolean); return l.length > 1 ? l : [] }
  const has = (text: string, l: string) => { const w = words(text); return (l.length > 1 && w.includes(l)) || w.some((_, i) => w.slice(i, i + l.length).join('') === l && w.slice(i, i + l.length).every((x) => x.length === 1)) }
  return {
    nameKey: (s) => (rivals(s).length && initials(s) ? `${nameKey(s)}|${initials(s)}` : nameKey(s)),
    named: (name, text) => {
      const l = rivals(name)
      if (!l.length) return named(name, text)
      const own = initials(name)
      const alike = nameWords(name).length ? named(name, text) : true
      // Longest first: "A B" is not "A".
      const said = l.filter((x) => has(text, x)).sort((a, b) => b.length - a.length)[0] ?? ''
      // Two of these letters in one text, neither inside the other: it does not say which.
      if (l.some((x) => has(text, x) && !said.includes(x))) return false
      return alike && said === own && (own !== '' || nameWords(name).length > 0)
    },
  }
}

const BANK_WORDS = new Set(['check', 'chk', 'ck', 'deposit', 'wire', 'ach', 'debit', 'credit', 'withdrawal', 'withdraw', 'online', 'payment', 'pmt', 'ref', 'mobile', 'out', 'in', 'outgoing', 'incoming', 'transfer', 'xfer', 'remote', 'counter', 'paid', 'no', 'fed', 'to', 'from', 'funds', 'wired', 'wiring', 'wires', 'sent', 'received', 'domestic', 'fedwire'])
/** The text without the bank's own words and numbers: what is left can be a name. */
export const sayNobody = (text: string): string => words(text).filter((w) => !BANK_WORDS.has(w) && !/^\d+$/.test(w)).join(' ')
/** A description that names nobody: "CHECK 1043", "DEPOSIT", "ACH DEBIT 99120". */
export const namesNobody = (text: string): boolean => words(text).every((w) => BANK_WORDS.has(w) || /^\d+$/.test(w))
