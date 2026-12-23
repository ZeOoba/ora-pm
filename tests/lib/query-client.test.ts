// The close must never show what was true before the last save, whichever page the save came from.
import { MutationObserver, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { createQueryClient } from '../../src/lib/query-client'

const settle = () => new Promise((r) => setTimeout(r, 5))
const visit = (client: ReturnType<typeof createQueryClient>, queryKey: string[], queryFn: () => Promise<number>) => new QueryObserver(client, { queryKey, queryFn }).subscribe(() => {})

describe('the shared query client', () => {
  it('loads the close again on every visit, and keeps other pages for 30 seconds', async () => {
    const client = createQueryClient()
    const close = vi.fn(async () => 1), other = vi.fn(async () => 1)
    for (let i = 0; i < 2; i++) {
      const leave = [visit(client, ['close', 'package', 'e1', '2026-11'], close), visit(client, ['tenants'], other)]
      await settle()
      leave.forEach((f) => f())
    }
    expect(close).toHaveBeenCalledTimes(2)
    expect(other).toHaveBeenCalledTimes(1)
  })
  it.each([['works', async () => 'ok'], ['is refused', async () => { throw new Error('this result changed since you looked') }]])('loads the open close page again after a save that %s, from any page', async (_name, mutationFn) => {
    const client = createQueryClient()
    const close = vi.fn(async () => 1), banking = vi.fn(async () => 1)
    visit(client, ['close', 'board', '2026-11'], close)
    const leave = visit(client, ['banking', 'work', 'b1'], banking)
    await settle()
    await new MutationObserver<unknown, Error, void>(client, { mutationFn }).mutate().catch(() => {})
    await settle()
    expect(close).toHaveBeenCalledTimes(2)
    expect(banking).toHaveBeenCalledTimes(1) // not under the person's hands, only on the next visit
    leave()
    visit(client, ['banking', 'work', 'b1'], banking)
    await settle()
    expect(banking).toHaveBeenCalledTimes(2)
  })
})
