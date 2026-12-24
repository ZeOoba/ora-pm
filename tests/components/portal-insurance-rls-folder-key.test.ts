import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { PortalInsurance } from '../../src/portal/pages/PortalInsurance'

// The browser never chooses where a certificate is stored. It used to upload straight to Storage
// (OI-071: at first under the auth user id, later under tenants.id), and the storage policy refused
// both. The file now goes through POST /api/portal/insurance/file, which finds the tenant from the
// JWT; that route is tested on the real schema in tests/portal/portal-boundary.test.ts.
//
// No React-rendering test harness exists in this repo — no jsdom environment,
// no @testing-library/react (see vitest.config.ts's `environment: 'node'` and
// package.json's devDependencies) — so the upload call is verified
// by reading the component source, matching the established pattern in
// portal-paynow-client-request-id.test.ts / portal-account-autopay-error-handling.test.ts.
// The "meData not yet loaded" guard IS render-observable without a DOM
// (react-dom/server + TanStack Query renders the initial pending state), so
// that part is asserted behaviorally below.

vi.mock('../../src/portal/lib/supabase-portal', () => ({
  portalSupabase: {
    auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) },
  },
}))

vi.mock('../../src/portal/lib/portal-api', () => ({
  portalApi: { getMe: vi.fn() },
}))

describe('PortalInsurance — the certificate goes through the API, never straight to Storage', () => {
  const source = readFileSync(
    join(__dirname, '../../src/portal/pages/PortalInsurance.tsx'),
    'utf-8'
  )

  it('loads the tenant profile via the shared portal-me query', () => {
    expect(source).toMatch(/import\s*\{[^}]*\buseQuery\b[^}]*\}\s*from\s*['"]@tanstack\/react-query['"]/)
    expect(source).toMatch(/import\s*\{\s*portalApi\s*\}\s*from\s*['"]\.\.\/lib\/portal-api['"]/)
    expect(source).toMatch(/useQuery\(\{\s*queryKey:\s*\['portal-me'\],\s*queryFn:\s*portalApi\.getMe\s*\}\)/)
  })

  it('sends the file with portalApi.uploadCoi and saves the path the server answers with', () => {
    expect(source).toMatch(/const storagePath = file \? \(await portalApi\.uploadCoi\(file\)\)\.storage_path : null/)
    expect(source).toMatch(/storage_path: storagePath/)
    expect(source).not.toMatch(/portalSupabase\.storage|\.upload\(|insurance-certs/)
  })

  it('never uses the Supabase auth user id (session.user.id) anywhere in the component code', () => {
    // Strip // line comments first: the component is allowed to EXPLAIN the
    // bug in a comment; it just may not use the auth user id in code.
    const code = source.replace(/\/\/[^\n]*/g, '')
    expect(code).not.toMatch(/session\.user\.id/)
    expect(code).not.toMatch(/session\.user\b/)
  })

  it('refuses to submit (before any upload) when the tenant profile has not loaded', () => {
    const guardIdx = source.search(/if\s*\(!meData\?\.tenant\)\s*\{[^}]*return\s*\}/)
    expect(guardIdx).toBeGreaterThan(-1)
    expect(source.indexOf('portalApi.uploadCoi(')).toBeGreaterThan(guardIdx)
  })

  it('renders the submit button disabled while the tenant profile is still loading', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const markup = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(PortalInsurance))
    )
    // Initial render: useQuery is pending, meData is undefined — the submit
    // control must be disabled and say so, matching PortalPayNow's
    // `if (!meData?.tenant) return` convention made visible.
    const submitButton = markup.match(/<button[^>]*type="submit"[^>]*>[^<]*<\/button>/)?.[0]
    expect(submitButton).toBeDefined()
    expect(submitButton).toMatch(/\bdisabled=""/)
    expect(submitButton).not.toMatch(/Submit Certificate/)
  })
})
