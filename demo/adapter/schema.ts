// What PostgREST calls its schema cache: tables, keys, foreign keys and functions of the public schema.
import type { PGliteInterface } from '@electric-sql/pglite'

export type Column = { name: string; type: string; def: string | null }
export type Relation = { name: string; kind: string; columns: Column[]; pk: string[]; uniques: string[][] }
export type ForeignKey = { name: string; table: string; columns: string[]; refTable: string; refColumns: string[] }
export type FnArg = { name: string; type: string; hasDefault: boolean }
export type Fn = {
  name: string
  args: FnArg[]
  returnsSet: boolean
  /** void, scalar, or a row (a table's row type, or RETURNS TABLE / OUT parameters) */
  returns: 'void' | 'scalar' | 'row'
  returnsRelation: string | null
  outColumns: string[]
}
export type SchemaCache = { relations: Map<string, Relation>; foreignKeys: ForeignKey[]; functions: Map<string, Fn[]> }

const SCHEMA_SQL = `
SELECT json_build_object(
  'relations', (SELECT coalesce(json_agg(json_build_object(
      'name', c.relname, 'kind', c.relkind,
      'columns', (SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
                    'def', CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END) ORDER BY a.attnum)
                  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                  WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
      'uniques', (SELECT coalesce(json_agg(json_build_object('pk', i.indisprimary, 'columns',
                    (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum))), '[]')
                  FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL)
    )), '[]') FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','v','m','p','f')),
  'foreignKeys', (SELECT coalesce(json_agg(json_build_object('name', k.conname, 'table', c.relname, 'refTable', r.relname,
      'columns', (SELECT json_agg(a.attname ORDER BY x.ord) FROM unnest(k.conkey) WITH ORDINALITY x(n, ord) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.n),
      'refColumns', (SELECT json_agg(a.attname ORDER BY x.ord) FROM unnest(k.confkey) WITH ORDINALITY x(n, ord) JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = x.n)
    )), '[]') FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class r ON r.oid = k.confrelid
    WHERE k.contype = 'f' AND c.relnamespace = 'public'::regnamespace AND r.relnamespace = 'public'::regnamespace),
  'functions', (SELECT coalesce(json_agg(json_build_object('name', p.proname, 'set', p.proretset,
      'nargs', p.pronargs, 'ndefaults', p.pronargdefaults, 'names', p.proargnames, 'modes', p.proargmodes::text[],
      'types', (SELECT coalesce(json_agg(format_type(t.oid, NULL) ORDER BY t.ord), '[]') FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY t(oid, ord)),
      'rettype', format_type(p.prorettype, NULL), 'typtype', rt.typtype,
      'rel', (SELECT c.relname FROM pg_class c WHERE c.oid = rt.typrelid AND c.relkind <> 'c')
    )), '[]') FROM pg_proc p JOIN pg_type rt ON rt.oid = p.prorettype
    WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' AND p.prorettype <> 'trigger'::regtype
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e'))
)::text AS schema`

type RawFn = {
  name: string; set: boolean; nargs: number; ndefaults: number; names: string[] | null; modes: string[] | null
  types: string[]; rettype: string; typtype: string; rel: string | null
}

export async function loadSchema(pg: Pick<PGliteInterface, 'query'>): Promise<SchemaCache> {
  const { rows } = await pg.query<{ schema: string }>(SCHEMA_SQL)
  const raw = JSON.parse(rows[0].schema) as {
    relations: { name: string; kind: string; columns: Column[] | null; uniques: { pk: boolean; columns: string[] }[] }[]
    foreignKeys: ForeignKey[]
    functions: RawFn[]
  }
  const relations = new Map<string, Relation>()
  for (const r of raw.relations) {
    relations.set(r.name, {
      name: r.name, kind: r.kind, columns: r.columns ?? [],
      pk: r.uniques.find((u) => u.pk)?.columns ?? [], uniques: r.uniques.map((u) => u.columns),
    })
  }
  const functions = new Map<string, Fn[]>()
  for (const f of raw.functions) {
    const modes = f.modes ?? Array<string>(f.nargs).fill('i')
    const names = f.names ?? []
    const inNames = names.filter((_, i) => ['i', 'b', 'v'].includes(modes[i]))
    const args = f.types.map((type, i) => ({ name: inNames[i] ?? '', type, hasDefault: i >= f.nargs - f.ndefaults }))
    const outColumns = names.filter((_, i) => ['o', 'b', 't'].includes(modes[i]))
    const returns = f.rettype === 'void' ? 'void' : f.typtype === 'c' || f.rettype === 'record' ? 'row' : 'scalar'
    const fn: Fn = { name: f.name, args, returnsSet: f.set, returns, returnsRelation: f.rel, outColumns }
    functions.set(f.name, [...(functions.get(f.name) ?? []), fn])
  }
  return { relations, foreignKeys: raw.foreignKeys, functions }
}
