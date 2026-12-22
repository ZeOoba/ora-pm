// Vendors shared by bills, 1099 data and work orders. Written through the same client the routes use: the
// vendor screens are not merged yet, so there is no API for them here.
import { addDays, type SeedModule } from './context'

export const vendors: SeedModule = {
  name: 'vendors',
  async run(ctx) {
    const rows: Record<string, string | boolean>[] = [
      { name: 'Example Roofing Co', trade: 'Roofing', tax_classification: 'llc_partnership', tin_last4: '0001', w9_received_on: addDays(ctx.today, -400), coi_expires_on: addDays(ctx.today, 120) },
      { name: 'Sample Lawn and Snow', trade: 'Landscaping', tax_classification: 'individual', tin_last4: '0002', w9_received_on: addDays(ctx.today, -380), coi_expires_on: addDays(ctx.today, 20) },
      { name: 'Placeholder Plumbing', trade: 'Plumbing', tax_classification: 's_corp', tin_last4: '0003', w9_received_on: addDays(ctx.today, -200), coi_expires_on: addDays(ctx.today, 200) },
      { name: 'Test Electric Service', trade: 'Electrical', tax_classification: 'individual', coi_expires_on: addDays(ctx.today, -15), notes: 'W-9 not received yet (sample).' },
      { name: 'Demo Property Managers', trade: 'Management', tax_classification: 'c_corp', tin_last4: '0005', w9_received_on: addDays(ctx.today, -500) },
      { name: 'Fictional Law Office', trade: 'Legal', tax_classification: 'llc_corp', is_attorney: true, tin_last4: '0006', w9_received_on: addDays(ctx.today, -90) },
    ]
    for (const r of rows) {
      const v = { ...r, email: 'vendor@example.com', phone: '555-0101' } as Record<string, string | boolean>
      const { data, error } = await ctx.db.from('vendors').insert(v).select('id').single()
      if (error) throw new Error(`vendor ${String(v.name)}: ${error.message}`)
      ctx.vendors[String(v.name)] = data.id as string
    }
  },
}
