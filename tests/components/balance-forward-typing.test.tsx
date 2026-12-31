// @vitest-environment happy-dom
// Books › Balance forward, mounted for real: typing a balance must not unmount the table being typed
// into, and Apply must only ever send the hash of a preview made from the inputs now on screen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider, notifyManager, onlineManager } from '@tanstack/react-query'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock('../../src/lib/api', () => ({ api: { get: mocks.get, post: mocks.post } }))
vi.mock('sonner', () => ({ toast: { success: mocks.success, error: mocks.error } }))

import { BalanceForward } from '../../src/pages/books/BalanceForward'
import type { BfPlan, BfPlanRow } from '../../src/pages/books/balance-forward-helpers'

const row = (lease_id: string, tenant_name: string): BfPlanRow => ({
  lease_id, tenant_name, suite: null, property_name: 'Example Park', lease_status: 'active', qb_customers: [], qb_source: 'manual',
  qb_cents: 5000, app_cents: 0, adjustment_cents: 5000, status: 'adjust', note: null,
})
const plan = (plan_hash: string, over: Partial<BfPlan> = {}): BfPlan => ({
  llc: 'Example Flex, LLC', as_of: '2026-11-30', file_total_cents: null, unmatched_cents: 0,
  customers: [{ row: 1, customer: 'Sample Customer', cents: 5000, lease_id: 'lease-b', how: 'assigned' }],
  rows: [row('lease-a', 'Acme Example'), row('lease-b', 'Beta Example')], adjust_count: 2,
  errors: [], warnings: [], plan_hash, applied: false, written: [], ...over,
})

// React Query batches its updates on a timer by default; as microtasks, one flush() delivers them all.
notifyManager.setScheduler(queueMicrotask)

let root: Root
let host: HTMLElement

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement
const click = async (label: string) => { act(() => button(label).click()); await flush() }
const field = (label: string) => host.querySelector(`[aria-label="${label}"]`) as HTMLInputElement
const until = (check: () => void) => vi.waitFor(async () => { await flush(); check() }, { timeout: 10_000 })
const byId = (id: string) => document.getElementById(id) as unknown as HTMLInputElement | HTMLSelectElement
const setValue = async (el: HTMLInputElement | HTMLSelectElement, value: string) => {
  // The prototype's setter, so React sees the change as the user's.
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  await flush()
}
/** One input event per character into whatever holds focus, as a keyboard does. */
const typeText = async (text: string) => {
  for (const ch of text) {
    const el = document.activeElement as HTMLInputElement
    expect(el.tagName, `focus was lost before typing "${ch}"`).toBe('INPUT')
    await setValue(el, el.value + ch)
  }
}
const stale = () => host.textContent!.includes('This preview is out of date')
const deferred = () => {
  let resolve!: (v: unknown) => void
  let reject!: (e: unknown) => void
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const planCalls = () => mocks.post.mock.calls.filter(([url]) => url === '/balance-forwards/plan').map(([, body]) => body)

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  for (const m of Object.values(mocks)) m.mockReset()
  mocks.get.mockImplementation(async (url: string) => url === '/balance-forwards/llcs'
    ? { data: [{ name: 'Example Flex, LLC', properties: 1 }, { name: 'Sample Yard, LLC', properties: 1 }] }
    : { data: [] })
  mocks.post.mockResolvedValue({ data: plan('hash-1') })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(<QueryClientProvider client={client}><MemoryRouter><BalanceForward /></MemoryRouter></QueryClientProvider>))
  await until(() => expect(byId('bf-llc').textContent).toContain('Example Flex, LLC'))
  await setValue(byId('bf-llc'), 'Example Flex, LLC')
  await click('Preview')
  await until(() => expect(button('Apply…').disabled).toBe(false))
})
afterEach(() => {
  onlineManager.setOnline(true)
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('Balance forward: editing under a preview', () => {
  it('keeps the field mounted and focused while a full amount is typed; Apply waits for a new preview', async () => {
    expect(button('Apply…').disabled).toBe(false)
    const input = field('QuickBooks balance for Acme Example')
    input.focus()
    await typeText('1234.56')

    expect(input.isConnected).toBe(true)
    expect(field('QuickBooks balance for Acme Example')).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('1234.56')
    expect(stale()).toBe(true)
    expect(button('Apply…').disabled).toBe(true)

    mocks.post.mockResolvedValue({ data: plan('hash-2') })
    await click('Preview')
    expect(planCalls().at(-1).manual).toEqual({ 'lease-a': 123456 })
    expect(stale()).toBe(false)
    expect(button('Apply…').disabled).toBe(false)

    await click('Apply…')
    await click('Apply')
    expect(planCalls().at(-1)).toMatchObject({ apply: true, expected_plan_hash: 'hash-2', manual: { 'lease-a': 123456 } })
  })

  it('stays out of date when the typed amount is put back, and when the new preview fails', async () => {
    const input = field('QuickBooks balance for Acme Example')
    await setValue(input, '5')
    await setValue(input, '')
    expect(button('Apply…').disabled).toBe(true)
    mocks.post.mockRejectedValue(new Error('network down'))
    await click('Preview')
    expect(mocks.error).toHaveBeenCalledWith('network down')
    expect(input.isConnected).toBe(true)
    expect(stale()).toBe(true)
    expect(button('Apply…').disabled).toBe(true)
  })

  it('disarms a pending Apply confirmation on an edit', async () => {
    await click('Apply…')
    expect(button('Apply')).toBeDefined()
    await setValue(field('QuickBooks balance for Acme Example'), '7')
    expect(button('Apply')).toBeUndefined()
    expect(button('Apply…').disabled).toBe(true)
  })

  it('keeps the customer dropdown in place, showing the choice just made', async () => {
    const select = field('Lease for Sample Customer') as unknown as HTMLSelectElement
    await setValue(select, 'lease-a')
    expect(select.isConnected).toBe(true)
    expect(select.value).toBe('lease-a')
    expect(stale()).toBe(true)
    expect(button('Apply…').disabled).toBe(true)
    // Clearing the choice shows as cleared, not as the lease the old preview used.
    await setValue(select, '__choose')
    expect(select.value).toBe('__choose')
    await click('Preview')
    expect(planCalls().at(-1).assign).toEqual({})
  })

  it('ignores a preview whose inputs changed while it was loading', async () => {
    const slow = deferred()
    mocks.post.mockReturnValue(slow.promise)
    await click('Preview')
    await setValue(field('QuickBooks balance for Acme Example'), '9')
    slow.resolve({ data: plan('hash-old-inputs') })
    await flush()
    expect(stale()).toBe(true)
    expect(button('Apply…').disabled).toBe(true)
  })

  it('ignores the plan in a refusal whose inputs changed while it was loading', async () => {
    const slow = deferred()
    mocks.post.mockReturnValue(slow.promise)
    await click('Preview')
    await setValue(field('QuickBooks balance for Acme Example'), '9')
    slow.reject(Object.assign(new Error('409'), { body: { error: 'The figures changed', data: plan('hash-old-inputs') } }))
    await flush()
    expect(mocks.error).toHaveBeenCalledWith('The figures changed')
    expect(button('Apply…').disabled).toBe(true)
  })

  it('still reports and refreshes an apply that finishes after an edit', async () => {
    await click('Apply…')
    const slow = deferred()
    mocks.post.mockReturnValue(slow.promise)
    await click('Apply')
    await setValue(byId('bf-llc'), 'Sample Yard, LLC')
    mocks.get.mockClear()
    slow.resolve({ data: plan('hash-1', { applied: true, written: [{ id: 'bf-1' }] }) })
    await flush()
    expect(mocks.success).toHaveBeenCalledWith('1 balance forward applied as of 2026-11-30')
    // The other LLC's plan is not shown under the LLC now selected.
    expect(field('QuickBooks balance for Acme Example')).toBeNull()
    await setValue(byId('bf-llc'), 'Example Flex, LLC')
    expect(mocks.get).toHaveBeenCalledWith('/balance-forwards?llc=Example%20Flex%2C%20LLC')
  })

  it('fails an apply pressed offline at once, and never sends it later', async () => {
    await click('Apply…')
    onlineManager.setOnline(false)
    mocks.post.mockRejectedValue(new Error('Failed to fetch'))
    await click('Apply')
    expect(mocks.error).toHaveBeenCalledWith('Failed to fetch')
    await setValue(field('QuickBooks balance for Acme Example'), '9')
    mocks.post.mockClear()
    act(() => onlineManager.setOnline(true))
    await flush()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('drops the preview when the LLC or the date changes', async () => {
    await setValue(byId('bf-asof'), '2026-10-31')
    expect(field('QuickBooks balance for Acme Example')).toBeNull()
    expect(button('Apply…').disabled).toBe(true)
    await click('Preview')
    expect(button('Apply…').disabled).toBe(false)
    await setValue(byId('bf-llc'), 'Sample Yard, LLC')
    expect(field('QuickBooks balance for Acme Example')).toBeNull()
    expect(button('Apply…').disabled).toBe(true)
  })

  it('drops the preview when a new file is chosen', async () => {
    const chooser = host.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['Example Flex\n'], 'aging.csv', { type: 'text/csv' })
    Object.defineProperty(chooser, 'files', { value: [file], configurable: true })
    act(() => { chooser.dispatchEvent(new Event('change', { bubbles: true })) })
    await until(() => expect(host.textContent).toContain('aging.csv'))
    expect(field('QuickBooks balance for Acme Example')).toBeNull()
    expect(button('Apply…').disabled).toBe(true)
  })
})
