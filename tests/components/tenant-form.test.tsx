import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/supabase', () => ({ supabase: {} }))
import { TenantForm } from '../../src/pages/tenants/TenantForm'

const render = (path: string) => {
  const router = createMemoryRouter([{ path: '/tenants/new', element: <TenantForm /> }, { path: '/tenants/:id/edit', element: <TenantForm /> }], { initialEntries: [path] })
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><RouterProvider router={router} /></QueryClientProvider>)
}

describe('TenantForm', () => {
  it('shows no form to save until the tenant it edits is loaded', () => {
    expect(render('/tenants/t1/edit')).toContain('Edit Tenant')
    expect(render('/tenants/t1/edit')).not.toContain('<form')
    expect(render('/tenants/new')).toContain('<form')
  })
})
