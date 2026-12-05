import type { Context, Next } from 'hono'

const enc = new TextEncoder()

// OI-086: constant-time equality for a shared secret. Both sides are hashed to a fixed-length
// SHA-256 digest first, so the byte loop below always runs 32 iterations with no early return,
// whatever the inputs' lengths or where they first differ (a plain `!==` stops at the first
// differing character). crypto.subtle is available in the Workers runtime and in Node 18+.
export async function secretsEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ])
  const x = new Uint8Array(da)
  const y = new Uint8Array(db)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

// Validates the Bearer token for protected cron endpoints
export async function cronAuthMiddleware(c: Context, next: Next): Promise<Response | void> {
  const authHeader = c.req.header('Authorization') ?? ''
  const secret = (c.env as { CRON_SECRET?: string })?.CRON_SECRET
  if (!secret || !(await secretsEqual(authHeader, `Bearer ${secret}`))) {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  await next()
}
