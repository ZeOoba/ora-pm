// Who may do what. ADMIN_EMAILS still decides who can sign in at all; this gives those people a role.
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { ADMIN_ROLES, type AdminRole } from '../lib/admin-roles'
import { adminAllowlist, switchedOn } from '../lib/admin-env'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string; ADMIN_EMAILS?: string; ADMIN_ROLES_ENFORCED?: string }
type Ctx = Context<{ Bindings: Env }>
type Row = { email: string; role: AdminRole; entity_scope: string[] | null }

export const teamRouter = new Hono<{ Bindings: Env }>()

const MemberSchema = z.object({ email: z.string().trim().toLowerCase().min(1).max(320), role: z.enum(ADMIN_ROLES) }).strict()

const readTeam = (c: Ctx) => getDb(c.env).from('admin_users').select('email, role, entity_scope').order('email')

/** The owners who can really manage the team: able to sign in, and not limited to some companies (admin-role.ts refuses those). */
function workingOwners(c: Ctx, rows: Row[]): string[] {
  const allowed = adminAllowlist(c.env.ADMIN_EMAILS)
  return rows.filter((r) => r.role === 'owner' && r.entity_scope === null && allowed.includes(r.email)).map((r) => r.email)
}

/**
 * Requests that overlap can each pass refusal() and together leave no owner. So after taking a role away, look again.
 * If none is left, the caller, whom refusal() found to be an owner, becomes one again. Never the person being changed:
 * they may not have been an owner. Returns the answer to give instead of success, or null.
 */
async function ownerLost(c: Ctx): Promise<Response | null> {
  const unsure = () => c.json({ error: 'The change was saved, but the team could not be checked. Reload this page and make sure there is an owner.' }, 503)
  const after = await readTeam(c)
  if (after.error) return unsure()
  if (workingOwners(c, after.data as Row[]).length > 0) return null
  const { error } = await getDb(c.env).from('admin_users').upsert({ email: (c.get('adminEmail') ?? '').toLowerCase(), role: 'owner' }, { onConflict: 'email' })
  return error ? unsure() : c.json({ error: 'Someone changed the team at the same moment and no owner was left, so you are an owner again. Reload this page.' }, 409)
}
const LAST_OWNER = 'The team needs at least one owner who can sign in. Make someone else an owner first.'

/**
 * Null when the caller may change the team. The middleware checks this only while roles are enforced, but a role handed
 * out before then takes effect later, so from the first owner on, only owners may change the team.
 */
function refusal(c: Ctx, rows: Row[], change: { email: string; role: AdminRole | null }): string | null {
  const owners = workingOwners(c, rows)
  if (owners.length === 0) return change.role === 'owner' ? null : 'Choose an owner first. Only owners can manage the team after that.'
  if (!owners.includes((c.get('adminEmail') ?? '').toLowerCase())) return 'Only an owner can change the team.'
  if (change.role !== 'owner' && owners.length === 1 && owners[0] === change.email) return LAST_OWNER
  return null
}

teamRouter.get('/', async (c) => {
  const { data, error } = await readTeam(c)
  if (error) return dbError(c, error, 'Failed to load the team')
  const roles = new Map((data as Row[]).map((r) => [r.email, r.role]))
  const allowed = adminAllowlist(c.env.ADMIN_EMAILS)
  const people = [...new Set([...allowed, ...roles.keys()])].sort().map((email) => ({ email, role: roles.get(email) ?? null, can_sign_in: allowed.includes(email) }))
  return c.json({ data: { enforced: switchedOn(c.env.ADMIN_ROLES_ENFORCED), me: (c.get('adminEmail') ?? '').toLowerCase(), people } })
})

teamRouter.put('/', async (c) => {
  const parsed = MemberSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { email, role } = parsed.data
  if (!adminAllowlist(c.env.ADMIN_EMAILS).includes(email)) {
    return c.json({ error: 'This person cannot sign in yet. Add their email to ADMIN_EMAILS first.' }, 422)
  }
  const team = await readTeam(c)
  if (team.error) return dbError(c, team.error, 'Failed to load the team')
  const no = refusal(c, team.data as Row[], { email, role })
  if (no) return c.json({ error: no }, 403)
  // entity_scope is left alone: a scoped row stays refused rather than being widened by a change of role.
  const { error } = await getDb(c.env).from('admin_users').upsert({ email, role }, { onConflict: 'email' })
  if (error) return dbError(c, error, 'Failed to save the role')
  const lost = role === 'owner' ? null : await ownerLost(c)
  if (lost) return lost
  return c.json({ data: { email, role } })
})

teamRouter.delete('/:email', async (c) => {
  const email = c.req.param('email').trim().toLowerCase()
  const team = await readTeam(c)
  if (team.error) return dbError(c, team.error, 'Failed to load the team')
  const rows = team.data as Row[]
  if (!rows.some((r) => r.email === email)) return c.json({ error: 'This person has no role' }, 404)
  const no = refusal(c, rows, { email, role: null })
  if (no) return c.json({ error: no }, 403)
  const { error } = await getDb(c.env).from('admin_users').delete().eq('email', email)
  if (error) return dbError(c, error, 'Failed to remove the role')
  const lost = await ownerLost(c)
  if (lost) return lost
  return c.json({ data: { email } })
})
