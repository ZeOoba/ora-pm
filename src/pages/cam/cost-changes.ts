export type CostChange = { id: string; year: number; property_id: string; property_name: string; suite: string | null; tenant_name: string | null; billed_total: number; current_total: number }
export type SettledChange = CostChange & {
  settlement_id: string; reason: string; settled_by: string; settled_at: string
  link_kind: 'payment' | 'charge' | null; link_date: string | null; link_amount: number | null; link_text: string | null; link_void: boolean
}
export type SettleLink = { kind: 'payment' | 'charge'; id: string; on_date: string; amount: number; note: string | null; voided: boolean }

export const tenantOf = (r: Pick<CostChange, 'tenant_name' | 'suite'>) => r.tenant_name ?? r.suite ?? 'a tenant'

/** One line per property, year and pair of totals, with the tenants it concerns. */
export function groupCostChanges(rows: readonly CostChange[]) {
  const by = new Map<string, { key: string; property: string; year: number; billed: number; now: number; tenants: string[]; rows: CostChange[] }>()
  for (const r of rows) {
    const key = [r.property_id, r.year, r.billed_total, r.current_total].join('|')
    const g = by.get(key) ?? { key, property: r.property_name, year: r.year, billed: Number(r.billed_total), now: Number(r.current_total), tenants: [], rows: [] }
    g.tenants.push(tenantOf(r))
    g.rows.push(r)
    by.set(key, g)
  }
  return [...by.values()]
}
export type CostChangeGroup = ReturnType<typeof groupCostChanges>[number]
