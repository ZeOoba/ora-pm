import { describe, expect, it } from 'vitest'
import { createApp, isAdminExempt } from '../../server/index'
import { allowedRoles, CHANGE_RULES } from '../../server/lib/admin-permissions'

const changes = [...new Set(createApp().routes
  .filter((r) => !['ALL', 'GET', 'HEAD'].includes(r.method) && r.path.startsWith('/api/') && !isAdminExempt(r.path))
  .map((r) => `${r.method} ${r.path}`))].sort()
const may = (method: string, path: string) => allowedRoles(method, path).join(' ')

describe('role rules', () => {
  // A new route fails here until someone decides who may use it. Until then only owners can.
  it('name every change the admin API can make, and nothing that no longer exists', () => {
    expect(changes.length).toBeGreaterThan(100)
    expect(Object.keys(CHANGE_RULES).sort()).toEqual(changes)
  })

  it('never let a viewer change anything, and always let an owner', () => {
    for (const route of changes) {
      const roles = allowedRoles(route.split(' ')[0], route.split(' ')[1].replace(/:\w+/g, 'x'))
      expect(roles, route).toContain('owner')
      expect(roles, route).not.toContain('viewer')
    }
  })

  it('keep the two halves of a payment apart', () => {
    expect(may('POST', '/api/ap/bills')).toBe('owner manager bookkeeper')
    expect(may('POST', '/api/ap/bills/b1/approve')).toBe('owner manager')
    expect(may('POST', '/api/ap/payments')).toBe('owner bookkeeper')
    expect(may('POST', '/api/payments')).toBe('owner bookkeeper')
    expect(may('POST', '/api/charges/void')).toBe('owner manager')
    expect(may('PUT', '/api/leases/l1')).toBe('owner manager')
  })

  it('leave an unlisted change to owners, and take the strictest rule when a path fits two', () => {
    expect(may('POST', '/api/something-new')).toBe('owner')
    expect(may('PATCH', '/api/tenants/t1')).toBe('owner')
    expect(may('POST', '/api/tenants/')).toBe('owner')
    expect(may('PUT', '/api/property-records/company/c1')).toBe('owner')
  })

  it('let every role read, except the team', () => {
    expect(may('GET', '/api/tenants')).toBe('owner manager bookkeeper viewer')
    expect(may('GET', '/api/team')).toBe('owner')
    expect(may('HEAD', '/api/team')).toBe('owner')
  })
})
