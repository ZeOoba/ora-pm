// Vendors, through the same form the Vendors page sends. One has no W-9 and an expired insurance certificate.
import { addDays, type SeedModule } from './context'

export const vendors: SeedModule = {
  name: 'vendors',
  run: (ctx) => ctx.at(`${ctx.months[0]}-01`, async () => {
    const start = `${ctx.months[0]}-01`
    const rows = [
      { name: 'Example Roofing Co', trade: 'Roofing', tax_classification: 'llc_partnership', tin_last4: '0001', w9_received_on: addDays(start, -40), coi_expires_on: addDays(ctx.today, 120), default_tax_box: 'nec' },
      { name: 'Sample Lawn and Snow', trade: 'Landscaping', tax_classification: 'individual', tin_last4: '0002', w9_received_on: addDays(start, -20), coi_expires_on: addDays(ctx.today, 20), default_tax_box: 'nec' },
      { name: 'Placeholder Plumbing', trade: 'Plumbing', tax_classification: 's_corp', tin_last4: '0003', w9_received_on: addDays(start, -90), coi_expires_on: addDays(ctx.today, 200), default_tax_box: 'nec' },
      { name: 'Test Electric Service', trade: 'Electrical', tax_classification: 'individual', coi_expires_on: addDays(ctx.today, -15), notes: 'W-9 asked for twice (sample).' },
      { name: 'Example Heating and Air', trade: 'HVAC', tax_classification: 'llc_corp', tin_last4: '0004', w9_received_on: addDays(start, -10), coi_expires_on: addDays(ctx.today, 260), default_tax_box: 'nec' },
      { name: 'Demo Property Managers', trade: 'Management', tax_classification: 'c_corp', tin_last4: '0005', w9_received_on: addDays(start, -200), default_tax_box: 'nec' },
      { name: 'Fictional Law Office', trade: 'Legal', tax_classification: 'llc_corp', is_attorney: true, tin_last4: '0006', w9_received_on: addDays(start, -5), default_tax_box: 'nec' },
      { name: 'Sample City Utilities', trade: 'Utilities', tax_classification: 'exempt', default_tax_box: 'none' },
      { name: 'Sample County Treasurer', trade: 'Property tax', tax_classification: 'exempt', default_tax_box: 'none' },
      { name: 'Example Mutual Insurance', trade: 'Insurance', tax_classification: 'c_corp', default_tax_box: 'none' },
    ]
    for (const v of rows) {
      const { data } = await ctx.api<{ data: { id: string } }>('POST', '/api/vendors', { ...v, email: 'vendor@example.com', phone: '555-0101' })
      ctx.vendors[v.name] = data.id
    }
  }),
}
