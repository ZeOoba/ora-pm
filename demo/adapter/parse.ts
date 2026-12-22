// Parsers for the parts of PostgREST's URL grammar: select lists, filters, logic trees and order terms.

export class PgrstError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: string | null = null,
    readonly hint: string | null = null,
  ) {
    super(message)
  }
}

const syntaxError = (what: string, input: string) =>
  new PgrstError(400, 'PGRST100', `"failed to parse ${what} (${input})"`, 'unexpected input')

export type Field = { column: string; path: { key: string; text: boolean }[] }
export type SelectField = { kind: 'field'; field: Field; alias: string | null; cast: string | null }
export type SelectStar = { kind: 'star' }
export type SelectEmbed = {
  kind: 'embed'; target: string; alias: string | null; hints: string[]; inner: boolean; spread: boolean; items: SelectItem[]
}
export type SelectItem = SelectField | SelectStar | SelectEmbed

export type Condition = { kind: 'cond'; negate: boolean; field: Field; op: string; quantifier: 'any' | 'all' | null; config: string | null; value: string; list: string[] | null }
export type Logic = { kind: 'logic'; negate: boolean; op: 'and' | 'or'; terms: Filter[] }
export type Filter = Condition | Logic

export type OrderTerm = { field: Field; related: string | null; dir: 'ASC' | 'DESC'; nulls: 'FIRST' | 'LAST' | null }

const OPS = ['eq', 'neq', 'gte', 'gt', 'lte', 'lt', 'like', 'ilike', 'match', 'imatch', 'isdistinct', 'is', 'in', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj', 'fts', 'plfts', 'phfts', 'wfts']
const OP_RE = new RegExp(`^(${[...OPS].sort((a, b) => b.length - a.length).join('|')})(?:\\(([^)]*)\\))?\\.`)

class Cursor {
  i = 0
  constructor(readonly s: string, readonly what: string) {}
  get done() { return this.i >= this.s.length }
  peek(n = 1) { return this.s.substr(this.i, n) }
  eat(t: string) { if (this.s.startsWith(t, this.i)) { this.i += t.length; return true } return false }
  fail(): never { throw syntaxError(this.what, this.s) }
  expect(t: string) { if (!this.eat(t)) this.fail() }
  quoted(): string {
    this.expect('"')
    let out = ''
    for (;;) {
      if (this.done) this.fail()
      const ch = this.s[this.i++]
      if (ch === '\\') { if (this.done) this.fail(); out += this.s[this.i++] } else if (ch === '"') return out
      else out += ch
    }
  }
  name(stop: RegExp): string {
    if (this.peek() === '"') return this.quoted()
    const start = this.i
    while (!this.done && !stop.test(this.s[this.i]) && this.peek(2) !== '->') this.i++
    const out = this.s.slice(start, this.i).trim()
    if (!out) this.fail()
    return out
  }
}

function parsePath(c: Cursor, stop: RegExp): Field['path'] {
  const path: Field['path'] = []
  while (c.peek(2) === '->') {
    c.i += 2
    const text = c.eat('>')
    path.push({ key: c.name(stop), text })
  }
  return path
}

export function parseField(text: string): Field {
  const c = new Cursor(text, 'field')
  const column = c.name(/[^\s\S]/)
  const path = parsePath(c, /[^\s\S]/)
  if (!c.done) c.fail()
  return { column, path }
}

export function parseSelect(text: string): SelectItem[] {
  const c = new Cursor(text, 'select parameter')
  const items = selectList(c, 0)
  if (!c.done) c.fail()
  return items
}

const SEL_STOP = /[,():!.]/
function selectList(c: Cursor, depth: number): SelectItem[] {
  const items: SelectItem[] = []
  if (c.done || c.peek() === ')') return items
  for (;;) {
    items.push(selectItem(c, depth))
    if (!c.eat(',')) return items
  }
}

function selectItem(c: Cursor, depth: number): SelectItem {
  if (c.eat('*')) return { kind: 'star' }
  const spread = c.eat('...')
  let name = c.name(SEL_STOP)
  let alias: string | null = null
  if (c.peek() === ':' && c.peek(2) !== '::') { c.i++; alias = name; name = c.name(SEL_STOP) }
  const path = parsePath(c, SEL_STOP)
  const hints: string[] = []
  let inner = false
  while (c.eat('!')) {
    const h = c.name(SEL_STOP)
    if (h === 'inner') inner = true
    else if (h !== 'left') hints.push(h)
  }
  if (c.eat('(')) {
    if (path.length) c.fail()
    const items = selectList(c, depth + 1)
    c.expect(')')
    return { kind: 'embed', target: name, alias, hints, inner, spread, items }
  }
  if (spread || hints.length || inner) c.fail()
  if (c.peek() === '.') {
    if (/^\.(sum|avg|count|max|min)\(\)/.test(c.s.slice(c.i))) throw new PgrstError(400, 'PGRST123', 'Use of aggregate functions is not allowed')
    c.fail()
  }
  let cast: string | null = null
  if (c.eat('::')) cast = c.name(/[,)]/)
  return { kind: 'field', field: { column: name, path }, alias, cast }
}

function parenList(c: Cursor): string[] {
  c.expect('(')
  const out: string[] = []
  if (c.eat(')')) return out
  for (;;) {
    if (c.peek() === '"') out.push(c.quoted())
    else {
      const start = c.i
      while (!c.done && c.s[c.i] !== ',' && c.s[c.i] !== ')') c.i++
      out.push(c.s.slice(start, c.i))
    }
    if (c.eat(')')) return out
    c.expect(',')
  }
}

function condition(c: Cursor, field: Field, inTree: boolean): Condition {
  const negate = c.eat('not.')
  const m = OP_RE.exec(c.s.slice(c.i))
  if (!m) return c.fail()
  c.i += m[0].length
  const op = m[1]
  const quantifier = m[2] === 'any' || m[2] === 'all' ? m[2] : null
  const config = m[2] !== undefined && !quantifier ? m[2] : null
  if (config !== null && !op.endsWith('fts')) c.fail()
  let value = ''
  let list: string[] | null = null
  if (op === 'in') list = parenList(c)
  else if (!inTree) { value = c.s.slice(c.i); c.i = c.s.length }
  else if (c.peek() === '"') value = c.quoted()
  else {
    // In a logic tree a value ends at , or ) except inside {...} (arrays) and (...)/[...] (ranges).
    const start = c.i
    let depth = 0
    while (!c.done) {
      const ch = c.s[c.i]
      if (ch === '{') depth++
      else if (ch === '}') depth--
      else if (depth === 0 && (ch === ',' || ch === ')')) break
      c.i++
    }
    value = c.s.slice(start, c.i)
  }
  return { kind: 'cond', negate, field, op, quantifier, config, value, list }
}

/** One `col=op.value` query parameter. */
export function parseFilter(column: string, text: string): Condition {
  const c = new Cursor(text, 'filter')
  const cond = condition(c, parseField(column), false)
  if (!c.done) c.fail()
  return cond
}

/** One `or=(...)`, `and=(...)`, `not.or=(...)` or `not.and=(...)` query parameter. */
export function parseLogic(key: string, text: string): Logic {
  const c = new Cursor(text, 'logic tree')
  const negate = key.startsWith('not.')
  const tree = logicBody(c, negate, key.replace('not.', '') as 'and' | 'or')
  if (!c.done) c.fail()
  return tree
}

function logicBody(c: Cursor, negate: boolean, op: 'and' | 'or'): Logic {
  c.expect('(')
  const terms: Filter[] = []
  do { terms.push(logicTerm(c)) } while (c.eat(','))
  c.expect(')')
  return { kind: 'logic', negate, op, terms }
}

function logicTerm(c: Cursor): Filter {
  while (c.eat(' ')) { /* PostgREST allows spaces between terms */ }
  const m = /^(not\.)?(and|or)(?=\()/.exec(c.s.slice(c.i))
  if (m) { c.i += m[0].length; return logicBody(c, Boolean(m[1]), m[2] as 'and' | 'or') }
  const column = c.name(/[.,()]/)
  const path = parsePath(c, /[.,()]/)
  c.expect('.')
  return condition(c, { column, path }, true)
}

export function parseOrder(text: string): OrderTerm[] {
  return text.split(',').filter(Boolean).map((term) => {
    const m = /^(.+?)(?:\.(asc|desc))?(?:\.(nullsfirst|nullslast))?$/.exec(term)
    if (!m) throw syntaxError('order', text)
    const rel = /^([^()]+)\((.+)\)$/.exec(m[1])
    return {
      field: parseField(rel ? rel[2] : m[1]), related: rel ? rel[1] : null,
      dir: m[2] === 'desc' ? 'DESC' : 'ASC', nulls: m[3] === 'nullsfirst' ? 'FIRST' : m[3] === 'nullslast' ? 'LAST' : null,
    } as const
  })
}

/** Splits `leases.units.status` into its embed path and the rest, leaving `->` paths alone. */
export function splitEmbedKey(key: string): { path: string[]; rest: string } {
  const arrow = key.indexOf('->')
  const head = arrow < 0 ? key : key.slice(0, arrow)
  const tail = arrow < 0 ? '' : key.slice(arrow)
  const parts = head.split('.')
  let take = 1
  if (parts.length >= 2 && parts[parts.length - 2] === 'not' && /^(and|or)$/.test(parts[parts.length - 1])) take = 2
  return { path: parts.slice(0, parts.length - take), rest: parts.slice(parts.length - take).join('.') + tail }
}
