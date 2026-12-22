// SQL text helpers for the PostgREST adapter. Values are written as quoted literals of unknown type, which is
// how PostgREST lets Postgres coerce a filter value to the column's own type.

export function ident(name: string): string {
  if (name.includes('\0')) throw new Error('identifier contains NUL')
  return `"${name.replace(/"/g, '""')}"`
}

export function literal(value: string): string {
  if (value.includes('\0')) throw new Error('value contains NUL')
  const quoted = `'${value.replace(/'/g, "''").replace(/\\/g, '\\\\')}'`
  return value.includes('\\') ? `E${quoted}` : quoted
}

export function arrayLiteral(values: string[]): string {
  return literal(`{${values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`)
}
