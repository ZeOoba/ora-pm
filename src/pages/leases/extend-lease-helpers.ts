// Pure helpers for ExtendLease.tsx. The server (server/lib/lease-extension.ts) checks everything that matters.
export interface ExtensionLease { id: string; start_date: string; end_date: string; base_rent_monthly: number; cam_estimate_monthly: number }
export interface ExtensionForm { newEnd: string; steps: { start: string; rent: string }[]; cam: string; camStart: string; noticeDate: string; noticeText: string }
export interface ExtensionBody {
  expected_end_date: string
  new_end_date: string
  rent_steps: { effective_start: string; base_rent_monthly: number }[]
  cam_estimate_monthly: number | null
  cam_start: string | null
  option_notice_date: string | null
  option_notice_description: string | null
}

export function dayAfter(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/** 2027-01 -> January 2027 */
export function monthLabel(period: string): string {
  return new Date(`${period}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

/** The rent is left blank on purpose: a prefilled old rent is easy to save by mistake. */
export function emptyExtensionForm(lease: ExtensionLease): ExtensionForm {
  return { newEnd: '', steps: [{ start: dayAfter(lease.end_date), rent: '' }], cam: '', camStart: '', noticeDate: '', noticeText: '' }
}

export function buildExtensionBody(lease: ExtensionLease, f: ExtensionForm): { body: ExtensionBody } | { error: string } {
  if (!f.newEnd) return { error: 'Enter the new end date.' }
  const steps: ExtensionBody['rent_steps'] = []
  for (const s of f.steps) {
    const rent = Number(s.rent)
    if (!s.start || s.rent.trim() === '' || !Number.isFinite(rent)) return { error: 'Enter a start date and an amount for every rent.' }
    steps.push({ effective_start: s.start, base_rent_monthly: rent })
  }
  const cam = f.cam.trim() === '' ? null : Number(f.cam)
  if (cam !== null && !Number.isFinite(cam)) return { error: 'CAM must be an amount.' }
  return {
    body: {
      expected_end_date: lease.end_date, new_end_date: f.newEnd, rent_steps: steps, cam_estimate_monthly: cam, cam_start: cam !== null && f.camStart ? f.camStart : null,
      option_notice_date: f.noticeDate || null, option_notice_description: f.noticeDate ? f.noticeText.trim() || null : null,
    },
  }
}
