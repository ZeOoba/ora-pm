import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { supabase } from '../lib/supabase'
import type { Session } from '@supabase/supabase-js'
import { adminMfaStep, type AdminMfaStep } from '../lib/admin-mfa'
import { ADMIN_MFA_EVENT } from '../lib/api'
import { AdminMfaChallenge, AdminMfaEnroll } from './AdminMfa'

// Per browser tab: an admin who chose "Not now" on enrollment is not asked again this tab, until the
// server requires MFA for everyone (ADMIN_MFA_REQUIRED), which forces the screen back with no skip.
const SKIP_KEY = 'ora-admin-mfa-enroll-skipped'

export function AdminAuthGuard({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null | 'loading'>('loading')
  const [mfa, setMfa] = useState<AdminMfaStep | 'loading'>('loading')
  const [forced, setForced] = useState(false)
  const navigate = useNavigate()

  const checkMfa = useCallback(async () => {
    let res: Awaited<ReturnType<typeof supabase.auth.mfa.getAuthenticatorAssuranceLevel>>
    try {
      res = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    } catch {
      setMfa('ok') // same fallback as an error result: never stuck on "Loading…"; the server still enforces
      return
    }
    const { data, error } = res
    // Fail closed to the challenge screen only when a factor is known to exist; an error reading the
    // level falls back to 'ok' because the server (admin-auth.ts) is the enforcement point and will
    // answer 403 mfa_* if a step is actually owed, which re-opens the right screen below.
    setMfa(error || !data ? 'ok' : adminMfaStep(data))
  }, [])

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      if (!data.session) navigate('/login', { replace: true })
      else void checkMfa()
    })

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, s) => {
      setSession(s)
      if (!s) navigate('/login', { replace: true })
    })
    return () => subscription.unsubscribe()
  }, [navigate, checkMfa])

  useEffect(() => {
    const onMfaRequired = (e: Event) => {
      const code = (e as CustomEvent<string>).detail
      setForced(true)
      setMfa(code === 'mfa_challenge_required' ? 'challenge' : 'enroll')
    }
    window.addEventListener(ADMIN_MFA_EVENT, onMfaRequired)
    return () => window.removeEventListener(ADMIN_MFA_EVENT, onMfaRequired)
  }, [])

  const verified = () => {
    setForced(false)
    setMfa('ok')
    // Queries that failed with the 403 before the step was completed need a reload to refetch.
    window.location.reload()
  }

  if (session === 'loading' || (session && mfa === 'loading')) {
    return (
      <div className="flex items-center justify-center h-screen text-muted-foreground text-sm">
        Loading…
      </div>
    )
  }
  if (!session) return null
  if (mfa === 'challenge') return <AdminMfaChallenge onVerified={verified} />
  if (mfa === 'enroll' && (forced || sessionStorage.getItem(SKIP_KEY) !== '1')) {
    return (
      <AdminMfaEnroll
        onVerified={verified}
        onSkip={forced ? undefined : () => { sessionStorage.setItem(SKIP_KEY, '1'); setMfa('ok') }}
      />
    )
  }
  return <>{children}</>
}
