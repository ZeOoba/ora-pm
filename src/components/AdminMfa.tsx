import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { Button } from './ui/Button'

// Admin console MFA screens (audit 2026-12-10 ora-pm #2), rendered by AdminAuthGuard in place of
// the app. The server (server/middleware/admin-auth.ts) is the enforcement point; these screens
// let an admin complete the TOTP step or enroll an authenticator without calling the app's API.

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-center min-h-screen bg-muted">
      <div className="w-full max-w-sm bg-white rounded-lg shadow-sm border border-border p-8 space-y-4">
        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Oxford Realty</p>
        <h1 className="text-xl font-bold text-foreground">{title}</h1>
        {children}
      </div>
    </div>
  )
}

function CodeForm({ busy, error, onSubmit, label }: { busy: boolean; error: string; onSubmit: (code: string) => void; label: string }) {
  const [code, setCode] = useState('')
  return (
    <form onSubmit={(e) => { e.preventDefault(); onSubmit(code) }} className="space-y-4">
      <input
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        required
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="123456"
        className="w-full rounded border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
      />
      {error && <p role="alert" className="text-sm text-status-danger">{error}</p>}
      <Button type="submit" variant="navy" disabled={busy} className="w-full">{label}</Button>
    </form>
  )
}

async function signOut() {
  await supabase.auth.signOut()
}

// Step-up for an admin who has a verified factor: challenge it and verify the code. No skip.
export function AdminMfaChallenge({ onVerified }: { onVerified: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function verify(code: string) {
    setBusy(true)
    setError('')
    try {
      const { data: factorsData, error: factorsError } = await supabase.auth.mfa.listFactors()
      if (factorsError) throw factorsError
      // Only ever challenge a verified factor, never a stale unverified one.
      const factor = factorsData?.totp?.filter((f) => f.status === 'verified')[0]
      if (!factor) throw new Error('No verified authenticator found for this account')
      const { data: challengeData, error: challengeError } = await supabase.auth.mfa.challenge({ factorId: factor.id })
      if (challengeError) throw challengeError
      const { error: verifyError } = await supabase.auth.mfa.verify({ factorId: factor.id, challengeId: challengeData.id, code })
      if (verifyError) throw verifyError
      onVerified()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Frame title="Verify it's you">
      <p className="text-sm text-muted-foreground">Enter the 6-digit code from your authenticator app.</p>
      <CodeForm busy={busy} error={error} onSubmit={verify} label="Verify" />
      <button type="button" onClick={signOut} className="text-xs text-muted-foreground underline">Sign out</button>
    </Frame>
  )
}

// Enrollment for an admin with no verified factor. `onSkip` is offered only while the server does
// not require MFA for everyone (ADMIN_MFA_REQUIRED); once it does, the API refuses an unenrolled
// admin with mfa_enrollment_required and AdminAuthGuard renders this screen with no skip.
export function AdminMfaEnroll({ onVerified, onSkip }: { onVerified: () => void; onSkip?: () => void }) {
  const [enrollment, setEnrollment] = useState<{ factorId: string; qrCode: string; secret: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // Setup stays disabled until the cleanup below finishes, so it can never unenroll the factor
  // the admin is about to create (REFUTE 2026-12-10).
  const [ready, setReady] = useState(false)

  useEffect(() => {
    // Clear factors left 'unverified' by an abandoned enrollment so they never accumulate.
    void (async () => {
      try {
        const { data } = await supabase.auth.mfa.listFactors()
        await Promise.all((data?.all ?? []).filter((f) => f.status === 'unverified').map((f) => supabase.auth.mfa.unenroll({ factorId: f.id })))
      } finally {
        setReady(true)
      }
    })()
  }, [])

  async function startEnrollment() {
    setBusy(true)
    setError('')
    try {
      const { data, error: enrollError } = await supabase.auth.mfa.enroll({ factorType: 'totp', issuer: 'Oxford Realty Advisors PM' })
      if (enrollError) throw enrollError
      setEnrollment({ factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start enrollment')
    } finally {
      setBusy(false)
    }
  }

  async function verify(code: string) {
    if (!enrollment) return
    setBusy(true)
    setError('')
    try {
      const { data: challengeData, error: challengeError } = await supabase.auth.mfa.challenge({ factorId: enrollment.factorId })
      if (challengeError) throw challengeError
      const { error: verifyError } = await supabase.auth.mfa.verify({ factorId: enrollment.factorId, challengeId: challengeData.id, code })
      if (verifyError) throw verifyError
      onVerified()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid code')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Frame title="Set up two-factor authentication">
      <p className="text-sm text-muted-foreground">
        The admin console moves tenant money and the books. Add an authenticator app so a stolen email sign-in link is not enough to get in.
      </p>
      {enrollment ? (
        <>
          <img src={enrollment.qrCode} alt="Authenticator QR code" className="mx-auto h-44 w-44" />
          <p className="text-xs text-muted-foreground break-all">Or enter this key: <code>{enrollment.secret}</code></p>
          <CodeForm busy={busy} error={error} onSubmit={verify} label="Verify and turn on" />
        </>
      ) : (
        <>
          {error && <p role="alert" className="text-sm text-status-danger">{error}</p>}
          <Button type="button" variant="navy" disabled={busy || !ready} onClick={startEnrollment} className="w-full">Set up authenticator</Button>
        </>
      )}
      <div className="flex justify-between">
        {onSkip ? <button type="button" onClick={onSkip} className="text-xs text-muted-foreground underline">Not now</button> : <span />}
        <button type="button" onClick={signOut} className="text-xs text-muted-foreground underline">Sign out</button>
      </div>
    </Frame>
  )
}
