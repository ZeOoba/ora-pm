// Stands in for src/lib/supabase.ts in the trial build only (see demo/vite.config.ts): the sample admin is always
// signed in, so there is no login, no password and nothing to steal.
import type { Session } from '@supabase/supabase-js'
import { localToken } from '../adapter/supabase'
import { SAMPLE_ADMIN } from '../seed/context'

const session = {
  access_token: localToken(SAMPLE_ADMIN), refresh_token: '', token_type: 'bearer', expires_in: 3600,
  user: { ...SAMPLE_ADMIN, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2025-01-01T00:00:00Z' },
} as unknown as Session

const ok = <T>(data: T) => Promise.resolve({ data, error: null })

export const supabase = {
  auth: {
    getSession: () => ok({ session }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    signInWithOtp: () => ok({}),
    signOut: () => Promise.resolve({ error: null }), // the router sends /login straight back to Today
    mfa: {
      getAuthenticatorAssuranceLevel: () => ok({ currentLevel: 'aal2', nextLevel: 'aal2', currentAuthenticationMethods: [] }),
      listFactors: () => ok({ all: [], totp: [], phone: [] }),
    },
  },
}
