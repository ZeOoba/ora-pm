// A PostgREST stand-in that answers supabase-js by running SQL on PGlite (real Postgres in WebAssembly).
//
// Used in two places: the browser trial build (demo/) and Vitest route tests (tests/fixtures/pglite-supabase.ts).
// It is never part of the production bundle: nothing under server/ or src/ imports it.
//
// What it mirrors, because the routes depend on it: one transaction per request running as service_role with
// constraint triggers firing at commit, the 1,000-row cap, JSON written by Postgres itself (so bigint, numeric,
// date and timestamptz text is identical), error codes and HTTP statuses, 406 PGRST116 for .single(), 416 PGRST103
// past the end of a counted range, and the refusal of UPDATE/DELETE without a filter.
//
// Checked request by request against PostgREST 13.0.7 on the same rows (about 100 requests). Known differences: the
// wording of parse errors, Content-Range on functions, and 201 rather than 200 for an upsert that only updated.
// PostgREST 13 also retries SQLSTATE 40001 without end; this answers it as an error, so do not raise 40001 from SQL.
//
// What it does not do: embedding across a view, aggregate functions in select, and pg_graphql/realtime.
import type { PGliteInterface, Transaction } from '@electric-sql/pglite'
import { arrayLiteral, ident, literal } from './sql'
import { loadSchema, type Fn, type ForeignKey, type Relation, type SchemaCache } from './schema'
import {
  parseFilter, parseLogic, parseOrder, parseSelect, PgrstError, splitEmbedKey,
  type Condition, type Field, type Filter, type OrderTerm, type SelectEmbed, type SelectItem,
} from './parse'

export type PostgrestOptions = {
  /** Same cap as supabase/config.toml max_rows (server/lib/postgrest-paging.ts depends on it). */
  maxRows?: number
  /** Database role for every request. The app only ever connects as service_role. */
  role?: string
}

type Shape = { filters: Filter[]; order: OrderTerm[]; limit: number | null; offset: number; children: Map<string, Shape> }
const newShape = (): Shape => ({ filters: [], order: [], limit: null, offset: 0, children: new Map() })

type Request_ = {
  method: string
  prefer: Set<string>
  accept: string
  shape: Shape
  select: SelectItem[]
  columns: string[] | null
  onConflict: string[] | null
  args: [string, string][]
}

type Join = { rel: Relation; many: boolean; on: (parent: string, child: string) => { from: string; where: string } }

// PostgREST exposes request headers as one JSON setting, with lower-case names.
const headersJson = (request: Request) => JSON.stringify(Object.fromEntries(request.headers))

export class PostgrestAdapter {
  private readonly maxRows: number
  private readonly role: string

  // `headers`: this request's, as JSON; handle() answers each request through its own copy, so two cannot mix.
  constructor(private readonly pg: PGliteInterface, opts: PostgrestOptions = {}, private schema: SchemaCache | null = null, private readonly headers = '{}') {
    this.maxRows = opts.maxRows ?? 1000
    this.role = opts.role ?? 'service_role'
  }

  /** Call after changing tables or functions, as Supabase does with NOTIFY pgrst. */
  async reloadSchema(): Promise<void> {
    this.schema = await loadSchema(this.pg)
  }

  /** `path` is what follows /rest/v1/, for example `charges` or `rpc/gl_post_entry`. */
  async handle(path: string, url: URL, request: Request): Promise<Response> {
    try {
      if (!this.schema) await this.reloadSchema()
      return await new PostgrestAdapter(this.pg, { maxRows: this.maxRows, role: this.role }, this.schema, headersJson(request)).route(path, url, request)
    } catch (e) {
      return errorResponse(e)
    }
  }

  private async route(path: string, url: URL, request: Request): Promise<Response> {
    const req = readRequest(url, request)
    const rpc = /^rpc\/([^/]+)$/.exec(path)
    if (rpc) return this.rpc(decodeURIComponent(rpc[1]), req, request)
    if (!path || path.includes('/')) throw new PgrstError(404, 'PGRST125', 'Invalid path specified in request URL')
    const rel = this.relation(decodeURIComponent(path))
    switch (request.method) {
      case 'GET':
      case 'HEAD':
        return this.read(req, rel, ident(rel.name))
      case 'POST':
        return this.insert(rel, req, await request.text())
      case 'PATCH':
        return this.update(rel, req, await request.text())
      case 'DELETE':
        return this.remove(rel, req)
      default:
        throw new PgrstError(405, 'PGRST117', `Unsupported HTTP method: ${request.method}`)
    }
  }

  private relation(name: string): Relation {
    const rel = this.schema!.relations.get(name)
    if (!rel) throw new PgrstError(404, 'PGRST205', `Could not find the table 'public.${name}' in the schema cache`)
    return rel
  }

  // One request, one transaction. Deferred constraint triggers run at COMMIT, so their errors surface here too.
  private async run<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${ident(this.role)}; SET LOCAL search_path = public; SET LOCAL TIME ZONE 'UTC';
        SELECT set_config('request.jwt.claims', ${literal(JSON.stringify({ role: this.role }))}, true), set_config('request.headers', ${literal(this.headers)}, true)`)
      return work(tx)
    })
  }

  // ── reads ────────────────────────────────────────────────────────────────

  private async read(req: Request_, rel: Relation, from: string): Promise<Response> {
    const { sql, base } = this.selectSql(rel, rel.name, from, req.select, req.shape, true, 1)
    const total = req.prefer.has('count=exact') || req.prefer.has('count=planned') || req.prefer.has('count=estimated')
      ? `(SELECT count(*) ${base})` : 'NULL'
    const row = await this.run(async (tx) => {
      const out = (await tx.query<Row>(
        `WITH pgrst_source AS (${sql}) SELECT coalesce(json_agg(s), '[]')::text AS body, count(*)::int AS n, ${total}::text AS total FROM pgrst_source s`)).rows[0]
      const all = out.total === null ? null : Number(out.total)
      // PostgREST answers 416 only when the total is known and the range starts past it.
      if (all !== null && req.shape.offset > all) {
        throw new PgrstError(416, 'PGRST103', 'Requested range not satisfiable', `An offset of ${req.shape.offset} was requested, but there are only ${all} rows.`)
      }
      return out
    })
    const count = row.total === null ? null : Number(row.total)
    const status = count !== null && row.n < count ? 206 : 200
    return this.respond(req, row, status, contentRange(req.shape.offset, row.n, count))
  }

  private respond(req: Request_, row: Row, status: number, range: string): Response {
    const headers = new Headers({ 'Content-Range': range })
    let body = row.body
    if (req.accept.includes('vnd.pgrst.object')) {
      if (row.n !== 1) throw singularError(row.n)
      headers.set('Content-Type', 'application/vnd.pgrst.object+json; charset=utf-8')
      body = body.trim().slice(1, -1)
    } else headers.set('Content-Type', 'application/json; charset=utf-8')
    return new Response(req.method === 'HEAD' ? null : body, { status, headers })
  }

  /** `sql` is the finished SELECT; `base` is its FROM/WHERE, reused for the exact count. */
  private selectSql(rel: Relation, alias: string, from: string, items: SelectItem[], shape: Shape, capped: boolean, depth: number,
    extra: { from: string; where: string } | null = null): { sql: string; base: string } {
    const a = ident(alias)
    const cols: string[] = []
    const joins: string[] = []
    const where: string[] = extra?.where ? [extra.where] : []
    const embedAliases = new Map<string, string>()
    let n = 0
    for (const item of items) {
      if (item.kind === 'star') cols.push(`${a}.*`)
      else if (item.kind === 'field') {
        const expr = fieldSql(a, item.field)
        const last = item.field.path[item.field.path.length - 1]
        const label = item.alias ?? (last && !/^\d+$/.test(last.key) ? last.key : item.field.column)
        cols.push(`${item.cast ? `(${expr})::${castType(item.cast)}` : expr} AS ${ident(label)}`)
      } else {
        const label = item.alias ?? item.target
        const lateral = `${alias}_${label}_${++n}`
        const join = this.findJoin(rel, item)
        const childAlias = `${join.rel.name}_${depth}`
        const sub = shape.children.get(label) ?? newShape()
        const on = join.on(a, ident(childAlias))
        const child = this.selectSql(join.rel, childAlias, ident(join.rel.name), item.items, sub, true, depth + 1, on)
        const j = `${ident(lateral)}.j`
        joins.push(`LEFT JOIN LATERAL (SELECT ${join.many ? 'json_agg(x)' : 'row_to_json(x)'} AS j FROM (${child.sql}) x) ${ident(lateral)} ON TRUE`)
        if (item.inner) where.push(`${j} IS NOT NULL`)
        embedAliases.set(label, j)
        if (item.spread) {
          if (join.many) throw new PgrstError(400, 'PGRST119', `A spread operation on '${item.target}' is not possible`, `'${rel.name}' and '${item.target}' do not form a many-to-one or one-to-one relationship`)
          for (const f of item.items) {
            if (f.kind !== 'field') throw new PgrstError(400, 'PGRST100', 'Only plain columns can be spread here')
            const key = f.alias ?? f.field.column
            cols.push(`${j}->${literal(key)} AS ${ident(key)}`)
          }
        } else if (item.items.length) cols.push(`${join.many ? `coalesce(${j}, '[]'::json)` : j} AS ${ident(label)}`)
      }
    }
    for (const f of shape.filters) where.push(filterSql(a, f, embedAliases))
    const base = `FROM ${from} AS ${a}${extra?.from ?? ''} ${joins.join(' ')}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
    const order = shape.order.map((t) => {
      let expr = fieldSql(a, t.field)
      if (t.related) {
        const embed = items.find((i): i is SelectEmbed => i.kind === 'embed' && (i.alias ?? i.target) === t.related)
        if (!embed) throw new PgrstError(400, 'PGRST108', `'${t.related}' is not an embedded resource in this request`)
        const join = this.findJoin(rel, embed)
        if (join.many) throw new PgrstError(400, 'PGRST118', `A related order on '${t.related}' is not possible`)
        const on = join.on(a, ident('ord'))
        expr = `(SELECT ${fieldSql(ident('ord'), t.field)} FROM ${ident(join.rel.name)} AS ${ident('ord')}${on.from} WHERE ${on.where})`
      }
      return `${expr} ${t.dir}${t.nulls ? ` NULLS ${t.nulls}` : ''}`
    })
    const limit = capped ? Math.min(shape.limit ?? this.maxRows, this.maxRows) : shape.limit
    const sql = `SELECT ${cols.length ? cols.join(', ') : ''} ${base}${order.length ? ` ORDER BY ${order.join(', ')}` : ''}`
      + `${limit === null ? '' : ` LIMIT ${limit}`}${shape.offset ? ` OFFSET ${shape.offset}` : ''}`
    return { sql, base }
  }

  private findJoin(parent: Relation, embed: SelectEmbed): Join {
    const { relations, foreignKeys } = this.schema!
    const found: { join: Join; names: string[]; label: string }[] = []
    const eq = (x: string, xs: string[], y: string, ys: string[]) => xs.map((c, i) => `${x}.${ident(c)} = ${y}.${ident(ys[i])}`).join(' AND ')
    const isUnique = (fk: ForeignKey) => relations.get(fk.table)!.uniques.some((u) => u.length === fk.columns.length && u.every((c) => fk.columns.includes(c)))
    for (const fk of foreignKeys) {
      const single = fk.columns.length === 1 ? fk.columns : []
      if (fk.table === parent.name && [fk.refTable, fk.name, ...single].includes(embed.target)) {
        found.push({
          names: [fk.name, ...single, fk.refTable], label: `${fk.name} using ${fk.table}(${fk.columns}) and ${fk.refTable}(${fk.refColumns})`,
          join: { rel: relations.get(fk.refTable)!, many: false, on: (p, c) => ({ from: '', where: eq(c, fk.refColumns, p, fk.columns) }) },
        })
      }
      if (fk.refTable === parent.name && [fk.table, fk.name].includes(embed.target)) {
        found.push({
          names: [fk.name, ...single, fk.table], label: `${fk.name} using ${fk.refTable}(${fk.refColumns}) and ${fk.table}(${fk.columns})`,
          join: { rel: relations.get(fk.table)!, many: !isUnique(fk), on: (p, c) => ({ from: '', where: eq(c, fk.columns, p, fk.refColumns) }) },
        })
      }
      // Many-to-many: a junction whose primary key holds both foreign keys.
      if (fk.refTable === parent.name) {
        const pk = relations.get(fk.table)!.pk
        for (const other of foreignKeys) {
          if (other === fk || other.table !== fk.table || other.refTable !== embed.target) continue
          if (![...fk.columns, ...other.columns].every((c) => pk.includes(c))) continue
          found.push({
            names: [fk.table, fk.name, other.name], label: `${fk.table} using ${fk.name} and ${other.name}`,
            join: {
              rel: relations.get(other.refTable)!, many: true,
              on: (p, c) => ({ from: `, ${ident(fk.table)} AS "pgrst_junction"`, where: `${eq('"pgrst_junction"', fk.columns, p, fk.refColumns)} AND ${eq('"pgrst_junction"', other.columns, c, other.refColumns)}` }),
            },
          })
        }
      }
    }
    const matches = found.filter((f) => embed.hints.every((h) => f.names.includes(h)))
    if (matches.length === 1) return matches[0].join
    if (matches.length === 0) {
      throw new PgrstError(400, 'PGRST200', `Could not find a relationship between '${parent.name}' and '${embed.target}' in the schema cache`,
        `Searched for a foreign key relationship between '${parent.name}' and '${embed.target}' in the schema 'public', but no matches were found.`)
    }
    throw new PgrstError(300, 'PGRST201', `Could not embed because more than one relationship was found for '${parent.name}' and '${embed.target}'`,
      matches.map((m) => m.label).join('; '), `Try changing '${embed.target}' to one of the following: ${matches.map((m) => `'${embed.target}!${m.names[0]}'`).join(', ')}.`)
  }

  // ── writes ───────────────────────────────────────────────────────────────

  private async insert(rel: Relation, req: Request_, text: string): Promise<Response> {
    const payload = parseBody(text)
    const rows = Array.isArray(payload) ? payload : [payload]
    if (!rows.every(isObject)) throw new PgrstError(400, 'PGRST102', 'Empty or invalid json')
    const keys = req.columns ?? Object.keys(rows[0] ?? {})
    if (!req.columns && rows.some((r) => Object.keys(r).length !== keys.length || keys.some((k) => !(k in r)))) {
      throw new PgrstError(400, 'PGRST102', 'All object keys must match')
    }
    const columns = keys.map((k) => this.writable(rel, k))
    const list = columns.map((c) => ident(c.name)).join(', ')
    let conflict = ''
    const merge = req.prefer.has('resolution=merge-duplicates')
    if (merge || req.prefer.has('resolution=ignore-duplicates')) {
      const target = req.onConflict ?? rel.pk
      if (target.length) {
        conflict = ` ON CONFLICT (${target.map(ident).join(', ')}) `
          + (merge && columns.length ? `DO UPDATE SET ${columns.map((c) => `${ident(c.name)} = EXCLUDED.${ident(c.name)}`).join(', ')}` : 'DO NOTHING')
      }
    }
    let source: string
    if (!columns.length) {
      if (!rows.length) return this.write(rel, req, null, 201)
      source = 'DEFAULT VALUES'
    } else {
      const defs = columns.map((c) => `${ident(c.name)} ${c.type}`).join(', ')
      const withDefault = req.prefer.has('missing=default') ? columns.filter((c) => c.def !== null) : []
      const data = `${literal(JSON.stringify(rows))}::jsonb`
      const from = withDefault.length
        ? `(SELECT jsonb_agg(jsonb_build_object(${withDefault.map((c) => `${literal(c.name)}, ${c.def}`).join(', ')}) || e) AS d FROM jsonb_array_elements(${data}) e) p, jsonb_to_recordset(p.d) AS r(${defs})`
        : `json_to_recordset(${literal(Array.isArray(payload) ? text : `[${text}]`)}::json) AS r(${defs})`
      source = `(${list}) SELECT ${columns.map((c) => `r.${ident(c.name)}`).join(', ')} FROM ${from}`
    }
    return this.write(rel, req, `INSERT INTO ${ident(rel.name)} ${source}${conflict}`, 201)
  }

  private async update(rel: Relation, req: Request_, text: string): Promise<Response> {
    const payload = parseBody(text)
    const row: unknown = Array.isArray(payload) ? payload[0] ?? {} : payload
    if (!isObject(row)) throw new PgrstError(400, 'PGRST102', 'Empty or invalid json')
    const columns = (req.columns ?? Object.keys(row)).map((k) => this.writable(rel, k))
    if (!columns.length) return this.write(rel, req, null, 200)
    const a = ident(rel.name)
    const sets = columns.map((c) => `${ident(c.name)} = "pgrst_body".${ident(c.name)}`).join(', ')
    const body = Array.isArray(payload) ? JSON.stringify(row) : text
    return this.write(rel, req, `UPDATE ${a} SET ${sets} FROM (SELECT * FROM json_to_record(${literal(body)}::json) AS r(${columns.map((c) => `${ident(c.name)} ${c.type}`).join(', ')})) AS "pgrst_body"${this.mutationWhere(rel, req, 'UPDATE')}`, 200)
  }

  private async remove(rel: Relation, req: Request_): Promise<Response> {
    return this.write(rel, req, `DELETE FROM ${ident(rel.name)}${this.mutationWhere(rel, req, 'DELETE')}`, 200)
  }

  // Supabase loads pg-safeupdate for API sessions: a whole-table UPDATE or DELETE is refused.
  private mutationWhere(rel: Relation, req: Request_, verb: string): string {
    if (!req.shape.filters.length) throw new PgrstError(400, '21000', `${verb} requires a WHERE clause`)
    return ` WHERE ${req.shape.filters.map((f) => filterSql(ident(rel.name), f)).join(' AND ')}`
  }

  private writable(rel: Relation, name: string) {
    const col = rel.columns.find((c) => c.name === name)
    if (!col) throw new PgrstError(400, 'PGRST204', `Could not find the '${name}' column of '${rel.name}' in the schema cache`)
    return col
  }

  private async write(rel: Relation, req: Request_, statement: string | null, fullStatus: number): Promise<Response> {
    const full = req.prefer.has('return=representation')
    // A singular Accept on a minimal write still checks the row count, as PostgREST does.
    const single = req.accept.includes('vnd.pgrst.object')
    if (statement === null) {
      if (full && single) throw singularError(0)
      return full ? new Response('[]', { status: fullStatus, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Range': '*/*' } })
        : new Response(null, { status: fullStatus === 201 ? 201 : 204, headers: { 'Content-Range': '*/*' } })
    }
    const shape = { ...req.shape, filters: [], limit: null, offset: 0 }
    const sql = full
      ? `WITH "pgrst_mutation" AS (${statement} RETURNING ${ident(rel.name)}.*), "pgrst_source" AS (${this.selectSql(rel, rel.name, '"pgrst_mutation"', req.select, shape, false, 1).sql})
         SELECT coalesce(json_agg(s), '[]')::text AS body, count(*)::int AS n, NULL AS total FROM "pgrst_source" s`
      : `WITH "pgrst_mutation" AS (${statement} RETURNING 1) SELECT '[]' AS body, count(*)::int AS n, NULL AS total FROM "pgrst_mutation"`
    const row = await this.run(async (tx) => {
      const out = (await tx.query<Row>(sql)).rows[0]
      if (single && out.n !== 1) throw singularError(out.n) // inside the transaction: the write is rolled back
      return out
    })
    const total = req.prefer.has('count=exact') ? row.n : null
    const range = req.method === 'PATCH' ? contentRange(0, row.n, total) : `*/${total ?? '*'}`
    if (!full) return new Response(null, { status: fullStatus === 201 ? 201 : 204, headers: { 'Content-Range': range } })
    return this.respond(req, row, fullStatus, range)
  }

  // ── functions ────────────────────────────────────────────────────────────

  private async rpc(name: string, req: Request_, request: Request): Promise<Response> {
    let body: Record<string, unknown> = {}
    let text = '{}'
    if (request.method === 'POST') {
      text = (await request.text()) || '{}'
      const parsed = parseBody(text)
      if (!isObject(parsed)) throw new PgrstError(400, 'PGRST102', 'Empty or invalid json')
      body = parsed
    }
    const overloads = this.schema!.functions.get(name) ?? []
    if (request.method !== 'POST') {
      // GET: parameters are arguments when a version of the function takes them, else filters on its rows.
      const known = new Set(overloads.flatMap((f) => f.args.map((x) => x.name)))
      for (const [k, v] of req.args) if (known.has(k)) body[k] = v
      req.shape.filters = req.shape.filters.filter((f) => f.kind !== 'cond' || !known.has(f.field.column))
      text = JSON.stringify(body)
    }
    const given = Object.keys(body)
    const fits = overloads.filter((f) => given.every((k) => f.args.some((x) => x.name === k)) && f.args.every((x) => x.hasDefault || given.includes(x.name)))
    if (fits.length === 0) {
      throw new PgrstError(404, 'PGRST202', `Could not find the function public.${name}${given.length ? `(${given.join(', ')})` : ' without parameters'} in the schema cache`,
        `Searched for the function public.${name} with ${given.length ? `parameters ${given.join(', ')}` : 'no parameters'}, but no matches were found in the schema cache.`)
    }
    if (fits.length > 1) throw new PgrstError(300, 'PGRST203', `Could not choose the best candidate function between: ${fits.map((f) => `public.${f.name}(${f.args.map((x) => `${x.name} => ${x.type}`).join(', ')})`).join(', ')}`)
    return this.callFn(fits[0], given, text, req)
  }

  private async callFn(fn: Fn, given: string[], text: string, req: Request_): Promise<Response> {
    const args = fn.args.filter((x) => given.includes(x.name))
    const call = `public.${ident(fn.name)}(${args.map((x) => `${ident(x.name)} := a.${ident(x.name)}`).join(', ')})`
    const argRow = args.length
      ? `(SELECT * FROM json_to_record(${literal(text)}::json) AS r(${args.map((x) => `${ident(x.name)} ${x.type}`).join(', ')})) AS a`
      : `(SELECT 1) AS a`
    if (fn.returns !== 'row') {
      const row = await this.run(async (tx) => (await tx.query<{ body: string | null }>(fn.returnsSet
        ? `SELECT coalesce(json_agg(v), '[]')::text AS body FROM ${argRow}, LATERAL ${call} AS f(v)`
        : `SELECT ${fn.returns === 'void' ? 'NULL::text' : 'coalesce(to_json(f.v)::text, \'null\')'} AS body FROM ${argRow}, LATERAL (SELECT ${call} AS v) f`)).rows[0])
      if (fn.returns === 'void') return new Response(null, { status: 204 })
      return new Response(row.body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
    }
    const known = fn.returnsRelation ? this.schema!.relations.get(fn.returnsRelation) : undefined
    const rel: Relation = known ?? { name: fn.name, kind: 'f', columns: fn.outColumns.map((name) => ({ name, type: 'text', def: null })), pk: [], uniques: [] }
    const from = `(SELECT f.* FROM ${argRow}, LATERAL ${call} AS f)`
    const { sql, base } = this.selectSql(rel, rel.name, from, req.select, req.shape, fn.returnsSet, 1)
    // The function must run once, so rows and count come from one pass over a materialized call.
    const counted = req.prefer.has('count=exact')
    const called = `"pgrst_call" AS MATERIALIZED ${from}`
    const row = await this.run(async (tx) => {
      const out = (await tx.query<Row>(`WITH ${called}, pgrst_source AS (${sql.replace(from, '"pgrst_call"')})
        SELECT coalesce(json_agg(s), '[]')::text AS body, count(*)::int AS n, ${counted ? `(SELECT count(*) ${base.replace(from, '"pgrst_call"')})::text` : 'NULL'} AS total FROM pgrst_source s`)).rows[0]
      if (fn.returnsSet && req.accept.includes('vnd.pgrst.object') && out.n !== 1) throw singularError(out.n)
      return out
    })
    if (!fn.returnsSet) {
      return new Response(row.body.trim().slice(1, -1) || 'null', { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
    }
    return this.respond(req, row, 200, contentRange(req.shape.offset, row.n, row.total === null ? null : Number(row.total)))
  }
}

type Row = { body: string; n: number; total: string | null }

function contentRange(offset: number, n: number, total: number | null): string {
  return `${n === 0 ? '*' : `${offset}-${offset + n - 1}`}/${total ?? '*'}`
}

function singularError(n: number): PgrstError {
  return new PgrstError(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', `The result contains ${n} rows`)
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new PgrstError(400, 'PGRST102', 'Empty or invalid json')
  }
}

function castType(cast: string): string {
  if (!/^[a-z_][a-z0-9_ ]*(\(\d+(,\d+)?\))?(\[\])?$/i.test(cast)) throw new PgrstError(400, 'PGRST100', `"failed to parse select parameter (${cast})"`)
  return cast
}

function fieldSql(alias: string, field: Field): string {
  const col = `${alias}.${ident(field.column)}`
  if (!field.path.length) return col
  return `to_jsonb(${col})${field.path.map((p) => `${p.text ? '->>' : '->'}${/^-?\d+$/.test(p.key) ? p.key : literal(p.key)}`).join('')}`
}

const BINARY: Record<string, string> = {
  eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'LIKE', ilike: 'ILIKE', match: '~', imatch: '~*',
  cs: '@>', cd: '<@', ov: '&&', sl: '<<', sr: '>>', nxr: '&<', nxl: '&>', adj: '-|-', isdistinct: 'IS DISTINCT FROM',
}
const FTS: Record<string, string> = { fts: 'to_tsquery', plfts: 'plainto_tsquery', phfts: 'phraseto_tsquery', wfts: 'websearch_to_tsquery' }

function filterSql(alias: string, f: Filter, embeds?: Map<string, string>): string {
  if (f.kind === 'logic') {
    const inner = `(${f.terms.map((t) => filterSql(alias, t, embeds)).join(f.op === 'or' ? ' OR ' : ' AND ')})`
    return f.negate ? `NOT ${inner}` : inner
  }
  const sql = conditionSql(alias, f, embeds)
  return f.negate ? `NOT (${sql})` : sql
}

function conditionSql(alias: string, f: Condition, embeds?: Map<string, string>): string {
  // `leases=not.is.null` tests an embedded resource, not a column.
  const embed = f.op === 'is' && !f.field.path.length ? embeds?.get(f.field.column) : undefined
  const left = embed ?? fieldSql(alias, f.field)
  if (f.op === 'is') {
    const v = f.value.toLowerCase()
    if (v === 'not_null') return `${left} IS NOT NULL`
    if (!['null', 'true', 'false', 'unknown'].includes(v)) throw new PgrstError(400, 'PGRST100', `"failed to parse filter (is.${f.value})"`, `unexpected "${f.value}" expecting null or trilean value (unknown, true, false)`)
    return `${left} IS ${v.toUpperCase()}`
  }
  if (f.op === 'in') return `${left} = ANY(${arrayLiteral(f.list ?? [])})`
  if (FTS[f.op]) return `${left} @@ ${FTS[f.op]}(${f.config ? `${literal(f.config)}, ` : ''}${literal(f.value)})`
  const value = f.op === 'like' || f.op === 'ilike' ? f.value.replace(/\*/g, '%') : f.value
  return `${left} ${BINARY[f.op]} ${f.quantifier ? `${f.quantifier.toUpperCase()}(${literal(value)})` : literal(value)}`
}

function readRequest(url: URL, request: Request): Request_ {
  const shape = newShape()
  const at = (path: string[]) => path.reduce((s, k) => {
    if (!s.children.has(k)) s.children.set(k, newShape())
    return s.children.get(k)!
  }, shape)
  const prefer = new Set((request.headers.get('Prefer') ?? '').split(',').map((p) => p.trim()).filter(Boolean))
  const req: Request_ = {
    method: request.method, prefer, accept: request.headers.get('Accept') ?? '', shape,
    select: [{ kind: 'star' }], columns: null, onConflict: null, args: [],
  }
  const int = (v: string) => {
    if (!/^-?\d+$/.test(v)) throw new PgrstError(400, 'PGRST100', `"failed to parse limit/offset (${v})"`)
    const n = Number(v)
    if (n < 0) throw new PgrstError(416, 'PGRST103', 'Requested range not satisfiable', 'Limit should be greater than or equal to zero.')
    return n
  }
  const names = (v: string) => v.split(',').map((c) => c.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
  for (const [key, value] of url.searchParams) {
    if (key === 'select') { req.select = parseSelect(value); continue }
    if (key === 'columns') { req.columns = names(value); continue }
    if (key === 'on_conflict') { req.onConflict = names(value); continue }
    const isRpc = url.pathname.includes('/rpc/')
    if (isRpc) req.args.push([key, value])
    const { path, rest } = splitEmbedKey(key)
    const node = at(path)
    if (rest === 'order') node.order = parseOrder(value)
    else if (rest === 'limit') node.limit = int(value)
    else if (rest === 'offset') node.offset = int(value)
    else if (/^(not\.)?(and|or)$/.test(rest)) node.filters.push(parseLogic(rest, value))
    else {
      try {
        node.filters.push(parseFilter(rest, value))
      } catch (e) {
        if (!isRpc) throw e // on an rpc GET this is an argument, not a filter
      }
    }
  }
  const range = /^(\d+)-(\d*)$/.exec(request.headers.get('Range') ?? '')
  if (range && request.method === 'GET') {
    shape.offset = Number(range[1])
    if (range[2]) shape.limit = Number(range[2]) - Number(range[1]) + 1
  }
  return req
}

function statusForSqlState(code: string): number {
  if (code === '23503' || code === '23505') return 409
  if (code === '25006') return 405
  if (code === '42883' || code === '42P01') return 404
  if (code === '42P17') return 500
  if (code === '42501') return 403
  if (code === 'P0001') return 400
  if (code === '57P01') return 503
  const pt = /^PT(\d{3})$/.exec(code)
  if (pt) return Number(pt[1])
  const byClass: Record<string, number> = {
    '08': 503, '09': 500, '0L': 403, '0P': 403, '25': 500, '28': 403, '2D': 500, '38': 500, '39': 500, '3B': 500, '40': 500,
    '53': 503, '54': 500, '55': 500, '57': 500, '58': 500, F0: 500, HV: 500, P0: 500, XX: 500,
  }
  return byClass[code.slice(0, 2)] ?? 400
}

function errorResponse(e: unknown): Response {
  if (e instanceof PgrstError) {
    return Response.json({ code: e.code, details: e.details, hint: e.hint, message: e.message }, { status: e.status })
  }
  const err = e as { code?: unknown; message?: string; detail?: string; hint?: string }
  if (typeof err?.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) {
    return Response.json({ code: err.code, details: err.detail ?? null, hint: err.hint ?? null, message: err.message }, { status: statusForSqlState(err.code) })
  }
  throw e // a fault in the adapter or the database, never something to dress up as an API answer
}
