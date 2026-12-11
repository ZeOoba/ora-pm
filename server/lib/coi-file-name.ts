// server/lib/coi-file-name.ts
//
// The one rule for a COI file name inside insurance-certs/<tenants.id>/ (OI-083), shared by the
// API (POST /api/portal/insurance checks it) and the portal (PortalInsurance.tsx uploads under it).
// Pure, no imports, so the client bundle can use it.
//
// The alphabet is Supabase Storage's own object-key alphabet minus '?', and excludes '%' / '#', so a
// stored path cannot later decode or parse into a different key when it is put into a signed-URL
// request. ASCII only: `\w` has no `u` flag.

export const COI_FILE_NAME = /^[\w!\-.*'() &$@=;:+,]{1,255}$/

const ALLOWED_CHAR = /^[\w!\-.*'() &$@=;:+,]$/
const MAX_LEN = 255
const FALLBACK = 'certificate'

/** True when `name` is a single acceptable file-name segment (not '.' or '..'). */
export function isSafeCoiFileName(name: string): boolean {
  return name !== '.' && name !== '..' && COI_FILE_NAME.test(name)
}

/**
 * A file name the API will accept, derived from what the tenant picked. An already-safe name comes
 * back unchanged (so its storage key is the same as before); otherwise each disallowed character
 * (per code point, so an emoji is one '_') becomes '_', and an over-long name is cut to 255
 * characters keeping its extension.
 */
export function toSafeCoiFileName(name: string): string {
  if (isSafeCoiFileName(name)) return name
  let out = Array.from(name, (ch) => (ALLOWED_CHAR.test(ch) ? ch : '_')).join('')
  if (out.length > MAX_LEN) {
    const dot = out.lastIndexOf('.')
    const ext = dot > 0 && out.length - dot <= 16 ? out.slice(dot) : ''
    out = out.slice(0, MAX_LEN - ext.length) + ext
  }
  // After truncation, which can leave only dots (e.g. 300 dots then a 20-character "extension").
  if (/^\.*$/.test(out)) out = FALLBACK
  return out
}
