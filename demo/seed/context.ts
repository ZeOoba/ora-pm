// What a seed module gets. Every module goes through the real API (`api`) or the same supabase-js client the
// routes use (`db`), never raw SQL, so the sample data can only be data the app itself would accept.
import type { SupabaseClient } from '@supabase/supabase-js'

export const SAMPLE_ADMIN = { id: 'd0000000-0000-4000-8000-000000000001', email: 'sample.admin@example.com' }

export type Company = {
  key: string
  name: string
  basis: 'accrual' | 'cash'
  id: string
  /** Account ids by number, see ACCOUNTS in companies.ts. */
  accounts: Record<string, string>
  propertyId: string
  /** Opening balance figures, in cents. */
  opening: { bank: number; land: number; building: number; depreciation: number; loan: number }
}
export type Lease = {
  id: string; key: string; company: Company; tenantId: string; tenantName: string; unitId: string; suite: string; sf: number
  rent: number; cam: number; deposit: number; start: string; end: string; status: 'active' | 'pending'; rentType: 'nnn' | 'gross' | 'modified_gross'
}

export type SeedContext = {
  db: SupabaseClient
  /** Calls the real app as the sample admin; throws on any answer that is not 2xx. */
  api: <T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) => Promise<T>
  /** POST /api/cron/... with the scheduler's secret. */
  cron: <T = unknown>(path: string) => Promise<T>
  /** The twelve months of activity, oldest first, as YYYY-MM. The last is the month before this one. */
  months: string[]
  /** Today in US Central, the ledger's day. */
  today: string
  /** Repeatable pseudo-random number in [0, 1), so two builds on one day agree. */
  random: () => number
  // Filled by earlier modules for later ones.
  companies: Company[]
  leases: Lease[]
  vendors: Record<string, string>
}

export type SeedModule = { name: string; run: (ctx: SeedContext) => Promise<void> }

export const dollars = (cents: number) => (cents / 100).toFixed(2)
/** Day `day` of YYYY-MM, clamped to the month's length. */
export function dateIn(month: string, day: number): string {
  const [y, m] = month.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`
}
export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7)
}

/** A manual journal entry through POST /api/gl/journal. Positive cents = debit, negative = credit. */
export async function journal(ctx: SeedContext, company: Company, date: string, memo: string, lines: [account: string, cents: number][]): Promise<void> {
  await ctx.api('POST', '/api/gl/journal', {
    entity_id: company.id, entry_date: date, memo,
    lines: lines.filter(([, c]) => c !== 0).map(([number, cents]) => ({
      account_id: company.accounts[number], ...(cents > 0 ? { debit: dollars(cents) } : { credit: dollars(-cents) }),
    })),
  })
}
