export type CostChange = { id: string; year: number; property_id: string; property_name: string; suite: string | null; tenant_name: string | null; billed_total: number; current_total: number }

/** One line per property, year and pair of totals, with the tenants it concerns. */
export function groupCostChanges(rows: readonly CostChange[]) {
  const by = new Map<string, { key: string; property: string; year: number; billed: number; now: number; tenants: string[] }>()
  for (const r of rows) {
    const key = [r.property_id, r.year, r.billed_total, r.current_total].join('|')
    const g = by.get(key) ?? { key, property: r.property_name, year: r.year, billed: Number(r.billed_total), now: Number(r.current_total), tenants: [] }
    g.tenants.push(r.tenant_name ?? r.suite ?? 'a tenant')
    by.set(key, g)
  }
  return [...by.values()]
}
