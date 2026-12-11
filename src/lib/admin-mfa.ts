// Admin console MFA step (audit 2026-12-10 ora-pm #2). Shaped around Supabase's
// mfa.getAuthenticatorAssuranceLevel(): nextLevel is 'aal2' once the user has a verified factor;
// currentLevel is 'aal2' only after this session completed mfa.verify.
//   challenge: a verified factor exists, this session has not cleared it -> must verify (no skip)
//   enroll:    no verified factor -> offer enrollment (skippable until ADMIN_MFA_REQUIRED is on;
//              the server is the enforcement point, this only decides which screen renders)
//   ok:        aal2 session
export type AdminMfaStep = 'challenge' | 'enroll' | 'ok'

export function adminMfaStep(aal: { currentLevel: string | null; nextLevel: string | null }): AdminMfaStep {
  if (aal.currentLevel === 'aal2') return 'ok'
  if (aal.nextLevel === 'aal2') return 'challenge'
  return 'enroll'
}

// A server 403 that only an authenticator can fix (server/middleware/admin-auth.ts).
export const ADMIN_MFA_ERROR_CODES = ['mfa_challenge_required', 'mfa_enrollment_required'] as const
