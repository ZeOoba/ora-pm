import { afterEach, describe, expect, it, vi } from 'vitest'
import { callLimit, countedDb } from '../../server/lib/call-budget'

afterEach(() => { vi.unstubAllGlobals() })

describe('outgoing-call budget', () => {
  it.each([[undefined, 50], ['', 50], ['abc', 50], ['0', 50], ['49', 50], ['-1', 50], ['1e9999', 50], ['100.5', 50], ['10000', 10000]])('a limit of %j is read as %i', (v, n) => {
    expect(callLimit(v)).toBe(n)
  })
  it('counts what leaves, a retried read twice, and keeps each request apart', async () => {
    const answers = [new Response('[]', { status: 503, headers: { 'Retry-After': '0' } }), Response.json([]), Response.json(1)]
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift()))
    const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'k' }
    const [a, b] = [countedDb(env), countedDb(env)]
    expect((await a.db.from('charges').select('id')).error).toBeNull()
    expect(a.used()).toBe(2)
    await a.db.rpc('f')
    expect([a.used(), b.used()]).toEqual([3, 0])
  })
})
