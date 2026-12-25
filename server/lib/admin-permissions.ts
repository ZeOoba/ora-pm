// Which admin role may make which change. Enforced by server/middleware/admin-role.ts when ADMIN_ROLES_ENFORCED is on.
//
// Reading is open to every role, except OWNER_READS. Every change is listed here by its exact route: a route that is
// not listed is for owners only, and tests/lib/admin-permissions.test.ts fails until it is listed.
//
// The split keeps one person from doing both halves of a payment. A bookkeeper enters bills and records money; a
// manager runs buildings and approves. So a bookkeeper cannot approve a bill, void a charge or change a lease, and a
// manager cannot record a payment or touch the bank. Owners can do everything, and only owners manage the team, load
// company data, delete a building, set up the books or sign a month.
import type { AdminRole } from './admin-roles'

type Who = 'M' | 'B' | 'MB' | 'O'
const ROLES: Record<Who, readonly AdminRole[]> = {
  O: ['owner'], M: ['owner', 'manager'], B: ['owner', 'bookkeeper'], MB: ['owner', 'manager', 'bookkeeper'],
}

/** `METHOD /path`, as registered in server/routes. */
export const CHANGE_RULES: Readonly<Record<string, Who>> = {
  // Buildings, tenants and leases
  'POST /api/properties': 'M', 'PUT /api/properties/:id': 'M', 'DELETE /api/properties/:id': 'O',
  'POST /api/units': 'M', 'PUT /api/units/:id': 'M', 'DELETE /api/units/:id': 'O',
  'POST /api/tenants': 'M', 'PUT /api/tenants/:id': 'M', 'POST /api/tenants/:id/correspondence': 'MB',
  'POST /api/leases': 'M', 'PUT /api/leases/:id': 'M', 'POST /api/leases/:id/amendments': 'M', 'POST /api/leases/:id/notices': 'M',
  'POST /api/leases/:id/extension/preview': 'M', 'POST /api/leases/:id/extension': 'M',
  'POST /api/leases/:id/terms/preview': 'M', 'POST /api/leases/:id/terms': 'M',
  'POST /api/intake/lease': 'M', 'POST /api/intake/lease/recheck': 'M', 'POST /api/intake/lease/approve': 'M',
  'PUT /api/renewals/:id': 'M', 'POST /api/insurance': 'M', 'PUT /api/insurance/:id': 'M',
  'PUT /api/property-records/:propertyId/facts': 'M', 'PUT /api/property-records/company/:entityId': 'O',
  'POST /api/property-records/:propertyId/:list': 'M', 'PUT /api/property-records/:list/:id': 'M',
  'POST /api/company-data/preview': 'MB', 'POST /api/company-data/load': 'O', 'POST /api/company-data/questions/:id/confirm': 'M',
  'POST /api/admin/tenants/:id/invite': 'M', 'DELETE /api/admin/tenants/:id/revoke-access': 'M',

  // Repairs and vendors
  'PUT /api/work-orders/settings': 'M', 'POST /api/work-orders/schedules': 'M', 'POST /api/work-orders/schedules/run': 'M',
  'PUT /api/work-orders/schedules/:id': 'M', 'POST /api/work-orders': 'M', 'POST /api/work-orders/:id/update': 'M',
  'POST /api/work-orders/:id/approve': 'M', 'POST /api/work-orders/:id/notes': 'MB', 'POST /api/work-orders/:id/costs': 'MB',
  'POST /api/work-orders/:id/costs/:costId/void': 'M', 'POST /api/work-orders/:id/costs/:costId/bill': 'MB',
  'POST /api/work-orders/:id/different-bill': 'MB', 'POST /api/work-orders/:id/charge': 'M', 'POST /api/work-orders/:id/charge/:chargeId/void': 'M',
  'POST /api/vendors': 'MB', 'PUT /api/vendors/:id': 'MB',

  // What tenants owe and pay
  'POST /api/charges': 'MB', 'POST /api/charges/void/preview': 'M', 'POST /api/charges/void': 'M', 'DELETE /api/charges/:id': 'M',
  'POST /api/payments': 'B', 'POST /api/payments/:id/return': 'B', 'POST /api/payments/:id/owe-back': 'B',
  'POST /api/collections/promises': 'MB', 'POST /api/collections/disputes': 'MB', 'PUT /api/collections/promises/:id': 'MB', 'PUT /api/collections/disputes/:id': 'MB',
  'POST /api/cam/calculate': 'MB', 'PUT /api/cam/:id/prior-estimates': 'MB', 'POST /api/cam/:id/approve': 'M',
  'POST /api/cam/changed-since-billed/settle': 'M', 'POST /api/cam/changed-since-billed/settled/:id/undo': 'M',
  'PUT /api/deposits/account': 'B', 'POST /api/deposits/events': 'B', 'POST /api/deposits/events/:id/void': 'B',
  'POST /api/deposits/events/:id/confirm-separate': 'B', 'POST /api/deposits/opening': 'B', 'POST /api/deposits/opening/void': 'B',
  'POST /api/balance-forwards/plan': 'B', 'POST /api/balance-forwards/:id/void': 'O',

  // Bills and costs
  'POST /api/ap/bills': 'MB', 'DELETE /api/ap/bills/:id': 'MB', 'POST /api/ap/bills/:id/approve': 'M', 'POST /api/ap/bills/:id/void': 'M',
  'POST /api/ap/payments': 'B', 'POST /api/ap/payments/:id/void': 'B', 'PUT /api/ap/payable-accounts/:entityId': 'B',
  'POST /api/expenses': 'MB', 'PUT /api/expenses/:id': 'MB', 'DELETE /api/expenses/:id': 'MB', 'POST /api/budgets': 'MB',

  // Bank
  'POST /api/banking/accounts': 'B', 'PUT /api/banking/accounts/:id': 'B', 'POST /api/banking/accounts/:id/opening-items': 'B',
  'DELETE /api/banking/opening-items/:itemId': 'B', 'POST /api/banking/accounts/:id/import': 'B', 'POST /api/banking/imports/:importId/remove': 'B',
  'POST /api/banking/accounts/:id/matches/auto': 'B', 'POST /api/banking/accounts/:id/matches': 'B', 'POST /api/banking/accounts/:id/post': 'B',
  'POST /api/banking/matches/:matchId/undo': 'B', 'POST /api/banking/accounts/:id/rules': 'B', 'PUT /api/banking/rules/:ruleId': 'B',
  'DELETE /api/banking/rules/:ruleId': 'B', 'POST /api/banking/accounts/:id/reconciliation': 'B',
  'POST /api/banking/reconciliations/:recId/freeze': 'B', 'POST /api/banking/reconciliations/:recId/reopen': 'B',

  // Books
  'POST /api/gl/entities': 'O', 'POST /api/gl/entities/:id/opening-balance': 'O', 'POST /api/gl/periods/lock': 'O',
  'POST /api/gl/entities/:id/accounts': 'B', 'POST /api/gl/entities/:id/accounts/qb-iif': 'B', 'PUT /api/gl/entities/:id/ar/accounts': 'B',
  'PUT /api/gl/entities/:id/ar/properties': 'B', 'POST /api/gl/entities/:id/ar/tieout': 'B', 'POST /api/gl/entities/:id/ar/run': 'B',
  'POST /api/gl/journal': 'B', 'POST /api/gl/journal/:id/reverse': 'B',
  'POST /api/close/adopt': 'O', 'POST /api/close/:id/:month/sign': 'O',
  'POST /api/close/recurring': 'B', 'POST /api/close/recurring/:id/stop': 'B', 'POST /api/close/recurring/run': 'B', 'POST /api/close/recurring/entries/:id/void': 'B',
  'PUT /api/close/:id/settings': 'B', 'POST /api/close/:id/contra-accounts': 'B', 'DELETE /api/close/:id/contra-accounts/:account': 'B',
  'POST /api/close/:id/:month/acknowledge': 'B', 'POST /api/close/:id/:month/notes': 'B',
  'POST /api/compare/:entityId/trial-balance': 'B', 'POST /api/compare/:entityId/explanations': 'B', 'POST /api/compare/:entityId/carry-forward': 'B',
  'POST /api/compare/explanations/:id/withdraw': 'B',
  'PUT /api/tax-forms/1099/affiliates': 'B', 'POST /api/tax-forms/1099/box': 'B',
  'POST /api/owner-funds/members': 'O', 'PUT /api/owner-funds/members/:id': 'O', 'POST /api/owner-funds/ownership': 'O', 'DELETE /api/owner-funds/ownership/:id': 'O',
  'PUT /api/owner-funds/accounts': 'B', 'POST /api/owner-funds/transfers': 'B', 'POST /api/owner-funds/transfers/:id/void': 'O',
  'POST /api/owner-funds/affiliates/opening': 'B',

  // Team
  'PUT /api/team': 'O', 'DELETE /api/team/:email': 'O',
}

/** Reads only an owner may make. */
export const OWNER_READS: readonly string[] = ['/api/team']

type Compiled = { segments: string[]; who: Who }
const byMethod = new Map<string, Compiled[]>()
for (const [route, who] of Object.entries(CHANGE_RULES)) {
  const [method, path] = route.split(' ')
  byMethod.set(method, [...(byMethod.get(method) ?? []), { segments: path.split('/'), who }])
}

function matches(rule: Compiled, path: string[]): boolean {
  return rule.segments.length === path.length && rule.segments.every((s, i) => (s.startsWith(':') ? path[i] !== '' : s === path[i]))
}

/** The roles that may make this request. A path that fits several rules takes the strictest, so no spelling widens it. */
export function allowedRoles(method: string, path: string): readonly AdminRole[] {
  if (method === 'GET' || method === 'HEAD') return OWNER_READS.includes(path) ? ROLES.O : ['owner', 'manager', 'bookkeeper', 'viewer']
  const parts = path.split('/')
  const fits = (byMethod.get(method) ?? []).filter((r) => matches(r, parts)).map((r) => ROLES[r.who])
  if (fits.length === 0) return ROLES.O
  return fits.reduce((a, b) => a.filter((role) => b.includes(role)))
}
