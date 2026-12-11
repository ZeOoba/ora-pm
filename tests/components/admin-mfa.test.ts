import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { adminMfaStep, ADMIN_MFA_ERROR_CODES } from '../../src/lib/admin-mfa'

// Audit 2026-12-10 ora-pm #2: admin console MFA screens. This repo has no DOM test harness
// (vitest environment 'node'; see tests/portal/portal-mfa.test.tsx), so the decision is a pure
// function tested directly and the flows are pinned by reading the component source.
const src = (p: string) => readFileSync(join(__dirname, '../../', p), 'utf-8')

describe('adminMfaStep', () => {
  it('aal2 session: ok', () => expect(adminMfaStep({ currentLevel: 'aal2', nextLevel: 'aal2' })).toBe('ok'))
  it('verified factor, aal1 session: challenge', () => expect(adminMfaStep({ currentLevel: 'aal1', nextLevel: 'aal2' })).toBe('challenge'))
  it('no verified factor: enroll', () => expect(adminMfaStep({ currentLevel: 'aal1', nextLevel: 'aal1' })).toBe('enroll'))
  it('unknown levels: enroll, never ok', () => expect(adminMfaStep({ currentLevel: null, nextLevel: null })).toBe('enroll'))
})

describe('the codes the SPA reacts to are the ones admin-auth.ts returns', () => {
  it('every code in ADMIN_MFA_ERROR_CODES appears in the middleware', () => {
    const mw = src('server/middleware/admin-auth.ts')
    for (const code of ADMIN_MFA_ERROR_CODES) expect(mw).toContain(`code: '${code}'`)
  })
})

describe('AdminMfa components', () => {
  const s = src('src/components/AdminMfa.tsx')
  it('challenge picks a VERIFIED factor, then challenge → verify with the returned challenge id', () => {
    expect(s).toMatch(/filter\(\(f\) => f\.status === 'verified'\)/)
    expect(s).toMatch(/mfa\.verify\(\{ factorId: factor\.id, challengeId: challengeData\.id, code \}\)/)
  })
  it('enrollment enrolls TOTP, renders the QR and the secret, then challenge → verify the new factor', () => {
    expect(s).toMatch(/mfa\.enroll\(\{ factorType: 'totp'/)
    expect(s).toMatch(/src=\{enrollment\.qrCode\}/) // auth-js returns a full data URI; never re-prefix
    expect(s).not.toMatch(/data:image\/svg\+xml;utf-8,\$\{enrollment\.qrCode\}/)
    expect(s).toMatch(/\{enrollment\.secret\}/)
    expect(s).toMatch(/mfa\.verify\(\{ factorId: enrollment\.factorId, challengeId: challengeData\.id, code \}\)/)
  })
  it('enrollment clears abandoned unverified factors', () => {
    expect(s).toMatch(/status === 'unverified'\)\.map\(\(f\) => supabase\.auth\.mfa\.unenroll/)
  })
  it('the challenge screen has no skip', () => {
    const challenge = s.slice(s.indexOf('export function AdminMfaChallenge'), s.indexOf('// Enrollment for an admin'))
    expect(challenge).not.toMatch(/onSkip|Not now/)
  })
})

describe('AdminAuthGuard', () => {
  const g = src('src/components/AdminAuthGuard.tsx')
  it('decides the screen from getAuthenticatorAssuranceLevel via adminMfaStep', () => {
    expect(g).toMatch(/mfa\.getAuthenticatorAssuranceLevel\(\)/)
    expect(g).toMatch(/adminMfaStep\(data\)/)
  })
  it('a server mfa_* 403 forces the screen and removes the skip', () => {
    expect(g).toMatch(/addEventListener\(ADMIN_MFA_EVENT/)
    expect(g).toMatch(/onSkip=\{forced \? undefined/)
  })
  it('the API client raises that event for both MFA codes on request() and download()', () => {
    const api = src('src/lib/api.ts')
    expect(api.match(/signalMfa\(res\.status, err\)/g)).toHaveLength(2)
  })
  it('lease intake (raw fetch) raises it too', () => {
    expect(src('src/pages/leases/LeaseIntake.tsx')).toMatch(/signalMfa\(res\.status, json\)/)
  })
})
