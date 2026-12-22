import { Hono } from 'hono'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }

export const ownerFundsRouter = new Hono<{ Bindings: Env }>()
