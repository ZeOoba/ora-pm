// Thirteen leases: long-running ones, two that end soon, one that starts mid-year, one that ended mid-year and one
// signed but not started.
import { addDays, addMonths, dateIn, type SeedModule } from './context'

type Plan = {
  key: string; company: string; suite: string; tenant: string; contact: string; rent: number; cam: number; type?: 'nnn' | 'gross' | 'modified_gross'
  /** Months from the first month of activity: when the lease starts and how many months it runs. */
  startsIn: number; term: number; coi: number | null
}
const PLANS: Plan[] = [
  { key: 'widgets', company: 'maple', suite: 'A', tenant: 'Acme Sample Widgets', contact: 'Pat Example', rent: 5_250, cam: 1_150, startsIn: -26, term: 60, coi: 210 },
  { key: 'lantern', company: 'maple', suite: 'B', tenant: 'Paper Lantern Test Prints', contact: 'Robin Placeholder', rent: 4_125, cam: 860, startsIn: -10, term: 36, coi: 40 },
  { key: 'gears', company: 'maple', suite: 'C', tenant: 'Imaginary Gear Company', contact: 'Sam Sample', rent: 6_600, cam: 1_435, startsIn: -40, term: 55, coi: -12 },
  { key: 'crates', company: 'maple', suite: 'D', tenant: 'Hypothetical Crate and Pallet', contact: 'Alex Testcase', rent: 5_100, cam: 1_150, startsIn: 4, term: 36, coi: 160 },
  { key: 'tiles', company: 'copper', suite: '101', tenant: 'Make Believe Tile Supply', contact: 'Jo Fictional', rent: 4_375, cam: 910, startsIn: -18, term: 60, coi: 95 },
  { key: 'motors', company: 'copper', suite: '102', tenant: 'Pretend Motor Repair', contact: 'Lee Demo', rent: 4_250, cam: 910, startsIn: -31, term: 46, coi: 130 },
  { key: 'labels', company: 'copper', suite: '103', tenant: 'Placeholder Label Works', contact: 'Kim Example', rent: 5_500, cam: 0, type: 'gross', startsIn: -7, term: 48, coi: 25 },
  { key: 'bakery', company: 'copper', suite: '104', tenant: 'Bygone Bakery Supply', contact: 'Jamie Example', rent: 4_900, cam: 1_090, startsIn: -30, term: 36, coi: null },
  { key: 'optics', company: 'copper', suite: '104', tenant: 'Storybook Optics', contact: 'Dana Sample', rent: 5_250, cam: 1_090, startsIn: 13, term: 60, coi: 300 },
  { key: 'canoes', company: 'heron', suite: '1', tenant: 'Fable Canoe Outfitters', contact: 'Chris Placeholder', rent: 2_800, cam: 0, type: 'gross', startsIn: -22, term: 48, coi: 75 },
  { key: 'bicycles', company: 'heron', suite: '2', tenant: 'Nonesuch Bicycle Parts', contact: 'Taylor Test', rent: 2_750, cam: 0, type: 'gross', startsIn: -5, term: 24, coi: 180 },
  { key: 'tents', company: 'heron', suite: '3', tenant: 'Fairytale Tent Rental', contact: 'Morgan Example', rent: 3_400, cam: 450, startsIn: -14, term: 60, coi: null },
  { key: 'kites', company: 'heron', suite: '4', tenant: 'Mythical Kite Factory', contact: 'Casey Demo', rent: 4_050, cam: 520, startsIn: -3, term: 36, coi: 220 },
]

export const leasing: SeedModule = {
  name: 'leasing',
  async run(ctx) {
    for (const p of PLANS) {
      const company = ctx.companies.find((c) => c.key === p.company)!
      const startMonth = addMonths(ctx.months[0], p.startsIn)
      const start = dateIn(startMonth, 1)
      const end = addDays(dateIn(addMonths(startMonth, p.term), 1), -1)
      // Running leases were entered when the books started; later ones a few weeks before they begin.
      const entered = p.startsIn <= 0 ? `${ctx.months[0]}-01` : addDays(start, p.startsIn > 11 ? -40 : -12)
      const deposit = p.startsIn > 11 ? 0 : p.rent
      const rentType = p.type ?? 'nnn'
      const saved = await ctx.at(entered, async () => {
        const { data: units } = await ctx.api<{ data: { id: string; suite: string; sf: number }[] }>('GET', `/api/units?property_id=${company.propertyId}`)
        const unit = units.find((u) => u.suite === p.suite)!
        const { data: tenant } = await ctx.api<{ data: { id: string } }>('POST', '/api/tenants', {
          name: p.tenant, contact_name: p.contact, contact_email: `${p.key}@example.com`, contact_phone: '555-0100', notes: 'Invented tenant for the trial version.',
        })
        // A lease entered before it starts is pending; the monthly billing run activates it.
        const { data: lease } = await ctx.api<{ data: { id: string } }>('POST', '/api/leases', {
          tenant_id: tenant.id, unit_id: unit.id, status: start > entered ? 'pending' : 'active', start_date: start, end_date: end, base_rent_monthly: p.rent, cam_estimate_monthly: p.cam,
          rent_type: rentType, security_deposit: deposit, proportionate_share_pct: rentType === 'nnn' ? Number((unit.sf / PROPERTY_SF[p.company]).toFixed(4)) : null,
        })
        return { unit, tenant, lease }
      })
      const { unit, tenant, lease } = saved
      if (start <= ctx.today && end >= ctx.today) await ctx.at(start > entered ? start : entered, () => ctx.api('PUT', `/api/units/${unit.id}`, { status: 'occupied' }))
      if (p.coi !== null) {
        await ctx.api('POST', '/api/insurance', {
          tenant_id: tenant.id, policy_type: 'general_liability', carrier: 'Example Mutual (sample)', policy_number: `SAMPLE-${p.key.toUpperCase()}`,
          coverage_amount: 1_000_000, effective_date: addDays(ctx.today, p.coi - 365), expiration_date: addDays(ctx.today, p.coi),
        })
      }
      ctx.leases.push({
        id: lease.id, key: p.key, company, tenantId: tenant.id, tenantName: p.tenant, unitId: unit.id, suite: p.suite, sf: unit.sf,
        rent: p.rent * 100, cam: p.cam * 100, deposit: deposit * 100, start, end, rentType,
      })
    }
    const gears = ctx.leases.find((l) => l.key === 'gears')!
    await ctx.at(dateIn(ctx.months[10], 12), () => ctx.api('POST', `/api/leases/${gears.id}/notices`, { notice_type: 'renewal_offer', sent_date: dateIn(ctx.months[10], 12), method: 'email', notes: 'Sample renewal offer.' }))
    const motors = ctx.leases.find((l) => l.key === 'motors')!
    await ctx.api('POST', `/api/tenants/${motors.tenantId}/correspondence`, {
      direction: 'inbound', contact_date: dateIn(ctx.months[11], 9), subject: 'Overhead door', summary: 'Asked for the overhead door to be adjusted (sample note).', method: 'phone',
    })
  },
}
const PROPERTY_SF: Record<string, number> = { maple: 31_500, copper: 22_000, heron: 19_000 }
