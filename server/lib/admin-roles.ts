// The admin role vocabulary. server/middleware/admin-auth.ts reads each admin's role from admin_users
// (0018); server/middleware/admin-role.ts enforces it when ADMIN_ROLES_ENFORCED is on; what each role
// may do is in ./admin-permissions.ts. ADMIN_EMAILS stays the sole authority for who may sign in.
//
// ADMIN_ROLES MUST mirror the admin_users.role CHECK in the migrations — change both in the same PR
// (tests/lib/admin-roles.test.ts fails on drift).
export const ADMIN_ROLES = ['owner', 'manager', 'bookkeeper', 'viewer'] as const

export type AdminRole = (typeof ADMIN_ROLES)[number]

// Where adminRole came from. Only 'row' carries a role (and a scope):
//   'row'   a stored admin_users row with a recognized role and a well-formed entity_scope
//   'none'  the lookup succeeded and there is no row for this email
//   'error' the lookup failed or timed out, or the stored row did not validate
export type AdminRoleSource = 'row' | 'none' | 'error'

export function isAdminRole(value: unknown): value is AdminRole {
  return typeof value === 'string' && (ADMIN_ROLES as readonly string[]).includes(value)
}
