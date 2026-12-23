export type AuthenticatorAssuranceLevel = 'aal1' | 'aal2' | null

export interface AalStatus {
  currentLevel: AuthenticatorAssuranceLevel
  nextLevel: AuthenticatorAssuranceLevel
}

export type AalGuardResult = 'challenge required' | 'session OK'

/**
 * Pure decision function for the portal's post-login AAL2 guard (OI-045).
 *
 * Shaped directly around Supabase's `mfa.getAuthenticatorAssuranceLevel()` response:
 * `nextLevel` comes back as `'aal2'` whenever the user has at least one *verified*
 * TOTP factor enrolled, regardless of whether the current session has actually
 * completed an MFA challenge yet. So `nextLevel === 'aal2' && currentLevel !== 'aal2'`
 * means "a verified factor exists, but this session hasn't cleared it" -- the tenant
 * must complete a challenge/verify step before the session is treated as fully
 * authenticated. A tenant with no verified factor never sees `nextLevel` rise above
 * `currentLevel`, so this guard is a no-op for them.
 */
export function checkAal2Guard({ currentLevel, nextLevel }: AalStatus): AalGuardResult {
  if (nextLevel === 'aal2' && currentLevel !== 'aal2') {
    return 'challenge required'
  }
  return 'session OK'
}

/** The last answer of the guard, and whose sign-in it was about. */
export interface GuardAnswer { userId: string; result: AalGuardResult | 'error' }

/**
 * What the portal may show for the session it holds now.
 *
 * Supabase sends a new session object for the same sign-in every time the browser tab comes back to the front
 * (SIGNED_IN from its visibility handler) and at every token refresh. Going back to 'checking' for those rebuilt the
 * whole portal under the tenant: coming back from the bank's tab in the middle of a payment threw the payment away.
 * So the last answer stands while the same person's new session is checked. An answer about anyone else counts for
 * nothing, and PortalApp drops the answer at sign-out, so a fresh sign-in always waits for its own check.
 */
export function guardStatus(userId: string, last: GuardAnswer | null): GuardAnswer['result'] | 'checking' {
  return last?.userId === userId ? last.result : 'checking'
}

export type GuardEvent =
  | { is: 'session'; userId: string | null }
  | { is: 'checked'; userId: string; result: GuardAnswer['result'] }
  | { is: 'retry' }
/** Every change of the answer. The same tenant's refreshed session changes nothing until its check has answered. */
export function guardReducer(last: GuardAnswer | null, e: GuardEvent): GuardAnswer | null {
  if (e.is === 'checked') return { userId: e.userId, result: e.result }
  if (e.is === 'session' && e.userId !== null && last?.userId === e.userId) return last
  return null
}
