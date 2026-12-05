import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { cronAuthMiddleware, secretsEqual } from '../../server/middleware/auth'

// OI-086: the CRON_SECRET gate fronts POST /api/cron/monthly-billing, which creates and confirms
// off-session ACH debits portfolio-wide. The comparison must not short-circuit on the first
// differing character. Timing cannot be asserted in a unit test; these pin the behavior, and
// secretsEqual's implementation (fixed-length digest compare) is what the review checks.

function appWith(secret: string | undefined) {
  const app = new Hono<{ Bindings: { CRON_SECRET?: string } }>()
  app.use('/*', cronAuthMiddleware)
  app.post('/x', (c) => c.json({ ok: true }))
  return (auth?: string) => app.request('/x', { method: 'POST', headers: auth === undefined ? {} : { Authorization: auth } }, { CRON_SECRET: secret })
}

describe('cronAuthMiddleware (OI-086)', () => {
  const call = appWith('s3cret-value')

  it('passes the exact bearer secret', async () => {
    expect((await call('Bearer s3cret-value')).status).toBe(200)
  })

  it.each([
    ['missing header', undefined],
    ['empty header', ''],
    ['wrong secret, same length', 'Bearer s3cret-valuX'],
    ['prefix of the secret', 'Bearer s3cret'],
    ['secret plus a suffix', 'Bearer s3cret-value-extra'],
    ['no Bearer scheme', 's3cret-value'],
    ['lowercase scheme', 'bearer s3cret-value'],
  ])('rejects %s', async (_label, auth) => {
    expect((await call(auth)).status).toBe(401)
  })

  it('rejects everything when CRON_SECRET is unset or empty', async () => {
    expect((await appWith(undefined)('Bearer ')).status).toBe(401)
    expect((await appWith(undefined)('Bearer undefined')).status).toBe(401)
    expect((await appWith('')('Bearer ')).status).toBe(401)
  })
})

describe('secretsEqual (OI-086)', () => {
  it('is true only for identical strings', async () => {
    expect(await secretsEqual('abc', 'abc')).toBe(true)
    expect(await secretsEqual('abc', 'abd')).toBe(false)
    expect(await secretsEqual('abc', 'ab')).toBe(false)
    expect(await secretsEqual('', 'a')).toBe(false)
    expect(await secretsEqual('é', 'e')).toBe(false)
  })
})
