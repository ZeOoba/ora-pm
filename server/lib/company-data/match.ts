// Matching names as people spell them. PURE. An exact match is after ordinary spelling differences only;
// anything looser is a question for a person (`near`), never a match.

const SUFFIX: Record<string, string> = {
  llc: 'llc', inc: 'inc', incorporated: 'inc', corp: 'corp', corporation: 'corp', co: 'co', company: 'co', ltd: 'ltd', limited: 'ltd', lp: 'lp', llp: 'llp', lllp: 'lllp', pllc: 'pllc', pc: 'pc', na: 'na',
}
const STREET: Record<string, string> = {
  street: 'st', avenue: 'ave', av: 'ave', road: 'rd', drive: 'dr', boulevard: 'blvd', lane: 'ln', court: 'ct', place: 'pl', parkway: 'pkwy', highway: 'hwy', circle: 'cir', terrace: 'ter', trail: 'trl', turnpike: 'tpke',
  north: 'n', south: 's', east: 'e', west: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
  first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th', seventh: '7th', eighth: '8th', ninth: '9th', tenth: '10th',
}
/** The same few hundred names are compared with each other many times over. */
function once<T>(f: (s: string) => T): (s: string) => T {
  const seen = new Map<string, T>()
  return (s) => {
    let v = seen.get(s)
    if (v === undefined) { if (seen.size > 20_000) seen.clear(); v = f(s); seen.set(s, v) }
    return v
  }
}
const words = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/\b(?:[a-z]\.){2,}[a-z]?/g, (m) => m.replace(/\./g, '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean)

/** Letters and digits only: spacing, case and punctuation do not matter. */
export const compact = once((s) => words(s).join(''))

export type NameKey = { full: string; core: string; suffix: string }
export const nameKey = once((s): NameKey => {
  const w = words(s).filter((x, i) => !(i === 0 && x === 'the'))
  const tail: string[] = []
  while (w.length > 1 && SUFFIX[w[w.length - 1]]) tail.unshift(SUFFIX[w.pop()!])
  return { full: [...w, ...tail].join(''), core: w.join(''), suffix: tail.join('') }
})
/** The same name: equal, or equal but for a legal ending that only one of them has. */
export const sameName = (a: NameKey, b: NameKey) => a.full === b.full || (a.core === b.core && (a.suffix === '' || b.suffix === ''))

export const placeKey = once((s) => words(s).map((w) => STREET[w] ?? w).join(' '))

/** "Suite 101", "#101" and "101" are one unit. "1-11" and "111" are not. */
export const unitKey = once((s): string => {
  const w = s.normalize('NFKC').toLowerCase().replace(/\b(?:suites?|ste|units?|bays?|no|number|spaces?)\b\.?|#/g, ' ').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
  const k = w.replace(/(?<=\p{L})-(?=\p{N})|(?<=\p{N})-(?=\p{L}(?!\p{L}))/gu, '')
  return k || compact(s)
})
/** The word a unit is called by: a bay and a suite with one number may be two places. Null when only the number is given. */
export const unitWord = (s: string): 'bay' | 'unit' | null => (/\bbays?\b/i.test(s) ? 'bay' : /\b(?:suites?|ste|units?|spaces?)\b/i.test(s) ? 'unit' : null)
/** Same number, and not called by two different words. */
export const sameUnit = (a: string, b: string) => unitKey(a) === unitKey(b) && (unitWord(a) === unitWord(b) || !unitWord(a) || !unitWord(b))
/** One unit's name with a letter or a part added: 101 and 101A, 101 and 101-B. */
export function unitPart(a: string, b: string): boolean {
  if (a === b) return false
  const [s, l] = a.length < b.length ? [a, b] : [b, a]
  return l.startsWith(s) && /^[-\p{L}]/u.test(l.slice(s.length))
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[b.length]
}
/** Close enough that a person should say whether they are the same. */
export function nearText(a: string, b: string): boolean {
  if (!a || !b) return false
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  if (s.length >= 5 && l.includes(s)) return true
  let p = 0
  while (p < s.length && s[p] === l[p]) p++
  if (p >= 8 && l.length - p <= 4) return true
  if (s.length < 4 || s.length / l.length < 0.8) return false
  return 1 - distance(a, b) / l.length >= 0.85
}
export const nearName = (a: NameKey, b: NameKey) => a.core === b.core || nearText(a.core, b.core)

/** House numbers in a street address, with ranges: "100-120 Main" -> [100, 120]. */
const numbers = (k: string) => { const m = /^(\d+)(?: (\d+)(?= ))?/.exec(k); return m ? [Number(m[1]), Number(m[2] ?? m[1])] : null }
export function nearPlace(a: string, b: string): boolean {
  if (!a || !b) return false
  const [x, y] = [numbers(a), numbers(b)]
  const rest = (k: string) => k.replace(/^\d+(?: \d+(?= ))?\s*/, '').split(' ').filter((w) => w.length > 2 && !Object.values(STREET).includes(w))
  if (x && y) return x[0] <= y[1] && y[0] <= x[1] && rest(a).some((w) => rest(b).some((v) => v === w || nearText(v, w)))
  return nearText(a.replace(/ /g, ''), b.replace(/ /g, ''))
}
