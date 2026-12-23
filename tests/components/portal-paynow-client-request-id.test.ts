import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// OI-035 / OI-064: one client_request_id and one payment_method_id for each payment, the same on every retry. They
// used to be refs of this page, checked here by reading its source. They are now kept by src/portal/lib/pay-memory.ts,
// outside the page, and tests/portal/portal-pay-once.test.ts runs the whole thing: retries, reloads, lost answers, new
// selections and refusals, against the real routes. What is left here is that the page does not go round it.
describe('PortalPayNow leaves the payment’s identity to pay()', () => {
  const source = readFileSync(join(__dirname, '../../src/portal/pages/PortalPayNow.tsx'), 'utf-8')
  const apiSource = readFileSync(join(__dirname, '../../src/portal/lib/portal-api.ts'), 'utf-8')

  it('makes no request id and keeps no payment method itself', () => {
    expect(source).not.toMatch(/randomUUID|requestId|clientRequestId|client_request_id|paymentMethodId|payment_method_id/)
    expect(source).not.toMatch(/createPaymentIntent|runPayAttempt|ensureStripeCustomer/)
    expect(source.match(/await pay\(\{/g)).toHaveLength(1)
  })
  it('names the payment by its own charges, lease and amount', () => {
    expect(source).toMatch(/tenantId: tenant\.id, tenant, leaseId, chargeIds: selectedCharges\.map\(ch => ch\.id\), amountCents: totalCents/)
  })
  it('portal-api.ts requires client_request_id on the createPaymentIntent request body type', () => {
    expect(apiSource).toMatch(/createPaymentIntent:\s*\(body:\s*\{[\s\S]*?client_request_id:\s*string[\s\S]*?\}\)/)
  })
  it('does not call the Stripe bank-linking sequence directly — delegates to runPayAttempt', () => {
    expect(source).not.toMatch(/collectBankAccountForSetup/)
    expect(source).not.toMatch(/confirmUsBankAccountSetup/)
    expect(source).not.toMatch(/portalApi\.createSetupIntent/)
  })
})
