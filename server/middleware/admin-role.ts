// Enforces admin roles, after adminAuthMiddleware has settled who the caller is. Off unless ADMIN_ROLES_ENFORCED is on,
// so roles can be handed out on the Team page first: turning it on before then would lock everyone out.
import type { Context, Next } from 'hono'
import { allowedRoles } from '../lib/admin-permissions'
import type { AdminRole } from '../lib/admin-roles'
import { switchedOn } from '../lib/admin-env'

const refuse = (error: string) => ({ error, code: 'role_forbidden' as const })
const PLURAL: Record<AdminRole, string> = { owner: 'owners', manager: 'managers', bookkeeper: 'bookkeepers', viewer: 'viewers' }

export async function adminRoleMiddleware(c: Context<{ Bindings: { ADMIN_ROLES_ENFORCED?: string } }>, next: Next) {
  if (!switchedOn(c.env.ADMIN_ROLES_ENFORCED)) return next()
  // Fails closed: no role, an unread role and an unset one are all refused.
  if (c.get('adminRoleSource') === 'error') return c.json({ error: 'Your role could not be checked. Try again.' }, 503)
  const role = c.get('adminRole')
  if (!role) return c.json(refuse('You have no role yet. Ask an owner to give you one on the Team page.'), 403)
  // A role limited to some companies is recorded (0018) but no page narrows to them yet, so it admits nothing.
  if (c.get('adminEntityScope')) return c.json(refuse('Your role is limited to certain companies, which the app cannot do yet. Ask an owner.'), 403)
  const allowed = allowedRoles(c.req.method, c.req.path)
  if (!allowed.includes(role)) {
    return c.json(refuse(`Your role (${role}) cannot do this. It is for ${allowed.map((r) => PLURAL[r]).join(' and ')}.`), 403)
  }
  return next()
}
