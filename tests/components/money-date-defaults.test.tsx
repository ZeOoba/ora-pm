// The date a money form starts with, at 7 pm in Chicago, when UTC is already on the next day.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, type ComponentType } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } } }))
// The forms open in a sheet, which needs a browser: here its content is drawn in place.
vi.mock('../../src/components/ui/sheet', () => { const Plain = ({ children }: { children?: React.ReactNode }) => createElement('div', null, children); return Object.fromEntries(['Sheet', 'SheetContent', 'SheetHeader', 'SheetTitle', 'SheetDescription', 'SheetFooter', 'SheetTrigger', 'SheetClose'].map((k) => [k, Plain])) })

beforeAll(() => { vi.useFakeTimers({ now: new Date('2026-12-05T01:00:00Z'), toFake: ['Date'] }) })
afterAll(() => { vi.useRealTimers() })
const html = (Page: ComponentType) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, createElement(Page))))
const dates = (s: string) => [...s.matchAll(/<input[^>]*type="date"[^>]*>/g)].map((m) => /value="([^"]*)"/.exec(m[0])?.[1])

describe('a money form opened at 7 pm in Chicago', () => {
  it('Record payment starts on today', async () => {
    const { PaymentsList } = await import('../../src/pages/payments/PaymentsList')
    expect(dates(html(PaymentsList))).toContain('2026-12-04')
  })
  it('Add expense starts on today', async () => {
    const { ExpensesList } = await import('../../src/pages/expenses/ExpensesList')
    expect(dates(html(ExpensesList))).toContain('2026-12-04')
  })
  it('a page left open overnight starts on the new day', async () => {
    const { PaymentsList } = await import('../../src/pages/payments/PaymentsList')
    vi.setSystemTime(new Date('2026-12-05T15:00:00Z'))
    expect(dates(html(PaymentsList))).toContain('2026-12-05')
    vi.setSystemTime(new Date('2026-12-08T01:00:00Z'))
    expect(dates(html(PaymentsList))).toContain('2026-12-07')
  })
})
