import { describe, it, expect } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

// Audit 2026-12-10, trigger-billing-ps1-silent-success: the laptop's monthly billing trigger read a
// missing counter as 0 and exited 0 after failed charges, failed debits, an unreadable 2xx reply, or
// leases left unprocessed. Its scheduled task flags a run only on a non-zero exit or a non-zero
// `remaining`, so those runs were reported as normal. Runs the real script against a 127.0.0.1 stub.
const SCRIPT = join(__dirname, '../../scripts/trigger-billing.ps1')

// `powershell` (5.1) is what the scheduled task runs; CI's Linux runner has only `pwsh`. One shell per run:
// each case is a process start. TEST_POWERSHELL=pwsh checks the other one on Windows.
const shell = (process.env.TEST_POWERSHELL ? [process.env.TEST_POWERSHELL] : ['powershell', 'pwsh'])
  .find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0)

type Reply = { status?: number; type?: string; body: unknown }

const ok = (over: object = {}) => ({ posted: 0, skipped: 139, errors: 0, chargeErrors: 0, autopayErrors: 0, errorMessages: [], leaseExceptions: [], remaining: 0, ...over })

// Answers the Nth call with the Nth reply (the last one repeats).
async function run(replies: Reply[]) {
  const calls: string[] = []
  const server = createServer((req, res) => {
    const r = replies[Math.min(calls.length, replies.length - 1)]!
    calls.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
    res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  const { port } = server.address() as AddressInfo
  // Async spawn: the stub lives in this process, so spawnSync would deadlock.
  // No stdin: Windows PowerShell 5.1 waits for an open input pipe to close before it exits.
  const child = spawn(shell!, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Secret', 'test-secret', '-BaseUrl', `http://127.0.0.1:${port}`], { timeout: 280_000, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr.on('data', (d: Buffer) => { out += d.toString() })
  const status = await new Promise<number | null>((done) => { child.on('close', done) })
  server.closeAllConnections()
  server.close()
  // PowerShell wraps long error lines at the console width.
  return { status, calls, out: out.replace(/\s+/g, ' ') }
}

it('a PowerShell is installed wherever CI runs these', () => {
  if (process.env.CI) expect(shell).toBeTruthy()
})

// A 5.1 start measured 23 s on a fully loaded laptop (2026-12-12), so the budget is wide; a real hang still fails.
describe.skipIf(!shell).concurrent('scripts/trigger-billing.ps1', { timeout: 300_000 }, () => {
  it('a clean run exits 0 after one authenticated POST', async () => {
    const r = await run([{ body: ok({ posted: 139, skipped: 0 }) }])
    expect(r.status, r.out).toBe(0)
    expect(r.calls).toHaveLength(1)
    expect(r.calls[0]).toMatch(/^POST \/api\/cron\/monthly-billing\?year=\d{4}&month=\d{1,2} Bearer test-secret$/)
    expect(r.out).toContain('posted=139 skipped=0 errors=0')
  })

  it('drains remaining over several calls and adds them up', async () => {
    const r = await run([{ body: ok({ posted: 100, remaining: 12 }) }, { body: ok({ posted: 8, remaining: 4 }) }, { body: ok({ posted: 4 }) }])
    expect(r.status, r.out).toBe(0)
    expect(r.calls).toHaveLength(3)
    expect(r.out).toMatch(/Totals across 3 call\(s\): posted=112 /)
  })

  it('warnings and lease exceptions alone are not a failure', async () => {
    const r = await run([{ body: ok({ errorMessages: ['held for review'], leaseExceptions: [{ lease_id: 'lease-1', reason: 'past_end_date', end_date: '2026-01-31' }] }) }])
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('held for review')
    expect(r.out).toContain('lease-1 [past_end_date')
  })

  it.each([
    ['charge errors', { errors: 1, chargeErrors: 1, errorMessages: ['charge not posted'] }, /chargeErrors=1 autopayErrors=0/],
    ['autopay errors', { errors: 2, autopayErrors: 2, errorMessages: ['card declined'] }, /chargeErrors=0 autopayErrors=2/],
    ['an errors total that leaves them out', { errors: 0, autopayErrors: 1 }, /chargeErrors=0 autopayErrors=1/],
  ])('%s in a 200 reply exit 1', async (_n, over, shown) => {
    const r = await run([{ body: ok(over) }])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toMatch(shown)
    expect(r.out).toMatch(/Billing finished with errors/)
  })

  it('an error on an early call still fails the run, after the drain finishes', async () => {
    const r = await run([{ body: ok({ errors: 1, autopayErrors: 1, remaining: 5 }) }, { body: ok() }])
    expect(r.status, r.out).toBe(1)
    expect(r.calls).toHaveLength(2)
  })

  it.each<[string, Reply]>([
    ['an HTML page', { type: 'text/html', body: '<html>Sign in</html>' }],
    ['an empty object', { body: {} }],
    ['a JSON null', { body: 'null' }],
    ['no remaining', { body: { ...ok(), remaining: undefined } }],
    ['a null counter', { body: ok({ autopayErrors: null }) }],
    ['a text counter', { body: ok({ posted: '139' }) }],
    ['a negative remaining', { body: ok({ remaining: -1 }) }],
  ])('a 200 reply with %s exits 1 and never reports totals', async (_n, reply) => {
    const r = await run([reply])
    expect(r.status, r.out).toBe(1)
    expect(r.calls).toHaveLength(1)
    expect(r.out).toMatch(/not the monthly-billing response/)
    expect(r.out).not.toContain('Totals')
  })

  it('leases left after the last allowed call exit 1', async () => {
    const r = await run([...Array(8).keys()].map((i) => ({ body: ok({ remaining: 80 - 8 * i }) })))
    expect(r.status, r.out).toBe(1)
    expect(r.calls).toHaveLength(8)
    expect(r.out).toMatch(/24 autopay-eligible lease\(s\) still unprocessed/)
  })

  it('a drain that stops making progress exits 1 at once', async () => {
    const r = await run([{ body: ok({ remaining: 5 }) }])
    expect(r.status, r.out).toBe(1)
    expect(r.calls).toHaveLength(2)
    expect(r.out).toMatch(/did not decrease/)
  })

  it.each([[500, { ...ok({ errors: 139, chargeErrors: 139 }), errorMessages: ['ZERO charges posted'] }, 'ZERO charges posted'], [401, { error: 'Unauthorized' }, 'Unauthorized']])(
    'HTTP %i exits 1, shows why, and is not retried', async (status, body, why) => {
      const r = await run([{ status, body }])
      expect(r.status, r.out).toBe(1)
      expect(r.calls).toHaveLength(1)
      expect(r.out).toContain(why)
    })
})
