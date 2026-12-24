import { describe, it, expect } from 'vitest'
import type { Charge, Lease, Payment } from '../../src/portal/lib/portal-api'

// Regression guard for the 2026-07-16 audit finding #7 (re-confirmed by REFUTE pass 2026-07-18):
// portal-api.ts hand-rolled Charge/Lease interfaces that diverged from the real Supabase schema
// (`supabase/migrations/0002_financial_tables.sql`). `charges` has no `status` column and its
// type column is named `type`, not `charge_type`; `leases` has `base_rent_monthly`, not
// `monthly_rent`. The divergence meant `ch.status === 'open'` (charges.status doesn't exist)
// silently returned an empty list, and `ch.charge_type.replace(...)` on the surviving code path
// would have thrown on any charge lacking a description. These literals use ONLY real schema
// field names — if portal-api.ts's Charge/Lease interfaces reintroduce a bogus field, or drop
// a real one, `tsc --noEmit` fails on this file (excess/missing property checks on the object
// literals below), independent of any runtime harness.
describe('portal-api Charge/Lease — schema-derived, no reintroduced field drift', () => {
  // Since 2026-12-23 it is also a Pick of the fields the portal endpoint sends (PORTAL_CHARGE_SELECT).
  it('Charge accepts only the charges columns the portal endpoint returns (no charge_type, no status)', () => {
    const charge: Charge = {
      id: 'c1',
      lease_id: 'l1',
      due_date: '2026-07-01',
      type: 'rent',
      amount: 3000,
      description: null,
    }
    expect(charge.type).toBe('rent')
    // @ts-expect-error billing internals are not part of the tenant projection
    const withKey: Charge = { ...charge, idempotency_key: 'k' }
    expect(withKey.id).toBe('c1')
  })

  it('Payment has no notes: those are the admin\'s own', () => {
    const payment: Payment = { id: 'p1', lease_id: 'l1', amount: 100, payment_date: '2026-07-01', stripe_status: null, returned_on: null }
    // @ts-expect-error internal payment notes are not part of the tenant projection
    const withNotes: Payment = { ...payment, notes: 'internal' }
    expect(withNotes.id).toBe('p1')
  })

  // M8 (2026-11-08): the portal Lease type is the tenant-safe projection the server returns
  // (PORTAL_LEASE_SELECT), a Pick of real leases columns. Internal fields (notes, options, TI,
  // expense stop) are excess properties here, so a page reaching for one fails tsc.
  it('Lease accepts only the tenant-safe leases columns the portal endpoint returns', () => {
    const lease: Lease = {
      id: 'l1',
      status: 'active',
      start_date: '2026-01-01',
      end_date: '2027-01-01',
      rent_type: 'nnn',
      base_rent_monthly: 3000,
      cam_estimate_monthly: 300,
      autopay_enabled: false,
      autopay_payment_method_id: null,
    }
    expect(lease.base_rent_monthly).toBe(3000)
    // @ts-expect-error internal landlord notes are not part of the tenant projection
    const withNotes: Lease = { ...lease, notes: 'internal' }
    expect(withNotes.id).toBe('l1')
  })
})
