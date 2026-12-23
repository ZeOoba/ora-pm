// Three invented companies, each with a chart of accounts, one property and its units.
import type { Company, SeedModule } from './context'

/** QuickBooks' own type for each number range, as its chart export writes it. */
const QB_TYPE: [from: string, type: string][] = [
  ['1000', 'BANK'], ['1050', 'OCASSET'], ['1200', 'AR'], ['1500', 'FIXASSET'], ['1800', 'OASSET'], ['2000', 'AP'], ['2100', 'OCLIAB'], ['2500', 'LTLIAB'],
  ['3000', 'EQUITY'], ['4000', 'INC'], ['4950', 'EXINC'], ['5000', 'EXP'], ['6000', 'EXEXP'],
]
const qbType = (number: string) => QB_TYPE.filter(([from]) => from <= number).at(-1)![1]

export const ACCOUNTS: [number: string, name: string][] = [
  ['1000', 'Operating Checking'],
  ['1050', 'Undeposited Funds'],
  ['1200', 'Accounts Receivable'],
  ['1500', 'Land'],
  ['1510', 'Building'],
  ['1590', 'Accumulated Depreciation'],
  ['1800', 'Due From Affiliates'],
  ['2000', 'Accounts Payable'],
  ['2100', 'Prepaid Rent'],
  ['2200', 'Security Deposits Held'],
  ['2300', 'Due To Affiliates'],
  ['2500', 'Mortgage Payable'],
  ['3000', 'Retained Earnings'],
  ['3100', 'Member Contributions'],
  ['3200', 'Member Distributions'],
  ['4000', 'Base Rent'],
  ['4100', 'CAM Recoveries'],
  ['4200', 'Late Fees'],
  ['4300', 'Utility Recoveries'],
  ['4900', 'Other Income'],
  ['4950', 'Interest Income'],
  ['5000', 'Property Taxes'],
  ['5100', 'Insurance'],
  ['5200', 'Repairs and Maintenance'],
  ['5300', 'Utilities'],
  ['5400', 'Management Fees'],
  ['5450', 'Professional Fees'],
  ['5500', 'Landscaping and Snow'],
  ['5900', 'Bank Fees'],
  ['6000', 'Mortgage Interest'],
  ['6100', 'Depreciation'],
]

type Plan = Pick<Company, 'key' | 'name' | 'basis' | 'opening'> & {
  property: { name: string; address: string; city: string; state: string; zip: string; cam_denominator_rsf: number }
  units: [suite: string, sf: number][]
}
const PLANS: Plan[] = [
  {
    key: 'maple', name: 'Sample Maple Holdings LLC', basis: 'accrual',
    opening: { bank: 184_250_00, land: 620_000_00, building: 2_480_000_00, depreciation: 254_400_00, loan: 1_850_000_00 },
    property: { name: 'Sample Maple Business Park', address: '100 Example Way', city: 'Sampleton', state: 'OH', zip: '00000', cam_denominator_rsf: 31_500 },
    units: [['A', 6_000], ['B', 4_500], ['C', 7_500], ['D', 6_000], ['E', 7_500]],
  },
  {
    key: 'copper', name: 'Sample Copper Works LLC', basis: 'accrual',
    opening: { bank: 96_480_00, land: 410_000_00, building: 1_530_000_00, depreciation: 117_700_00, loan: 0 },
    property: { name: 'Sample Copper Flex Center', address: '200 Placeholder Road', city: 'Exampleville', state: 'IN', zip: '00000', cam_denominator_rsf: 22_000 },
    units: [['101', 5_000], ['102', 5_000], ['103', 6_000], ['104', 6_000]],
  },
  {
    key: 'heron', name: 'Sample Heron Storage LLC', basis: 'cash',
    opening: { bank: 61_900_00, land: 275_000_00, building: 940_000_00, depreciation: 72_300_00, loan: 0 },
    property: { name: 'Sample Heron Warehouses', address: '300 Fictional Avenue', city: 'Testburg', state: 'MI', zip: '00000', cam_denominator_rsf: 19_000 },
    units: [['1', 4_000], ['2', 4_000], ['3', 5_000], ['4', 6_000]],
  },
]

export const companies: SeedModule = {
  name: 'companies',
  run: (ctx) => ctx.at(`${ctx.months[0]}-01`, async () => {
    for (const p of PLANS) {
      const { data: entity } = await ctx.api<{ data: { id: string } }>('POST', '/api/gl/entities', { name: p.name, accounting_basis: p.basis })
      // The chart comes in as a QuickBooks export, the way a real company's does.
      const iif = ['!ACCNT\tNAME\tACCNTTYPE\tACCNUM\tHIDDEN', ...ACCOUNTS.map(([number, name]) => `ACCNT\t${name}\t${qbType(number)}\t${number}\tN`)].join('\r\n')
      await ctx.api('POST', `/api/gl/entities/${entity.id}/accounts/qb-iif`, { iif, apply: true, expected_new: ACCOUNTS.length })
      const { data: rows } = await ctx.api<{ data: { id: string; number: string }[] }>('GET', `/api/gl/entities/${entity.id}/accounts`)
      const { data: property } = await ctx.api<{ data: { id: string } }>('POST', '/api/properties', {
        ...p.property, property_type: 'industrial', entity_llc: p.name, total_sf: p.units.reduce((s, [, sf]) => s + sf, 0), notes: 'Invented property for the trial version.',
      })
      await ctx.api('PUT', `/api/gl/entities/${entity.id}/ar/properties`, { property_id: property.id, assigned: true })
      for (const [suite, sf] of p.units) await ctx.api('POST', '/api/units', { property_id: property.id, suite, sf, status: 'vacant' })
      ctx.companies.push({
        key: p.key, name: p.name, basis: p.basis, id: entity.id, propertyId: property.id, opening: p.opening,
        accounts: Object.fromEntries(rows.map((r) => [r.number, r.id])),
      })
    }
  }),
}
