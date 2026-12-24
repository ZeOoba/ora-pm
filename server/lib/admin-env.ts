// How the admin settings are read. Apart from the middleware so that a test may replace that whole module.

/** ADMIN_EMAILS as lower-cased addresses. */
export function adminAllowlist(value: string | undefined): string[] {
  return (value ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
}

// ADMIN_MFA_REQUIRED and ADMIN_ROLES_ENFORCED: unset, empty, 'false', '0', 'off' or 'no' (any case, trimmed) = off; ANY other value
// = on. Fails closed on a typo ('TRUE', 'true ', 'ture'): a value someone set means they meant to enforce,
// and a silent off would leave every unenrolled admin on the email OTP alone (REFUTE 2026-12-10).
export function switchedOn(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase()
  return !(v === '' || v === 'false' || v === '0' || v === 'off' || v === 'no')
}
