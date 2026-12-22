import { Hono } from 'hono'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }

export const workOrdersRouter = new Hono<{ Bindings: Env }>()
