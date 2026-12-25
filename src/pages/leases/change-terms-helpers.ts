// Pure helpers for ChangeTerms.tsx. The server (server/lib/lease-change.ts) checks everything that matters.
export interface ChangeLease {
  id: string; version: number; start_date: string; end_date: string; base_rent_monthly: number; cam_estimate_monthly: number
  lease_rent_schedule?: { effective_start: string; base_rent_monthly: number; superseded_at: string | null }[]
}
export interface ChangeForm {
  kind: '' | 'amendment' | 'correction'
  rent: boolean; steps: { start: string; rent: string }[]
  cam: boolean; camStart: string; camAmount: string
  end: boolean; newEnd: string
}
export interface ChangeBody {
  version: number
  kind: 'amendment' | 'correction'
  rent_steps: { effective_start: string; base_rent_monthly: number }[] | null
  cam: { effective_start: string; amount_monthly: number } | null
  new_end_date: string | null
}

/** The first of next month, or the lease start if that is later: the first bill a change can still reach. */
export function firstChangeDate(lease: Pick<ChangeLease, 'start_date'>, today: string): string {
  const [y, m] = today.split('-').map(Number)
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  return lease.start_date > next ? lease.start_date : next
}

/** Rents already scheduled for later are listed, so replacing one is a choice. The new rent itself starts blank. */
export function emptyChangeForm(lease: ChangeLease, today: string): ChangeForm {
  const from = firstChangeDate(lease, today)
  const later = (lease.lease_rent_schedule ?? []).filter((r) => r.superseded_at === null && r.effective_start > from)
    .sort((a, b) => a.effective_start.localeCompare(b.effective_start))
  return {
    kind: '', rent: false, steps: [{ start: from, rent: '' }, ...later.map((r) => ({ start: r.effective_start, rent: String(r.base_rent_monthly) }))],
    cam: false, camStart: from, camAmount: '', end: false, newEnd: '',
  }
}

export function buildChangeBody(version: number, f: ChangeForm): { body: ChangeBody } | { error: string } {
  if (!f.rent && !f.cam && !f.end) return { error: 'Choose what is changing.' }
  if (f.kind === '') return { error: 'Choose why it is changing.' }
  const amount = (s: string) => (s.trim() === '' ? NaN : Number(s))
  const steps = f.steps.map((s) => ({ effective_start: s.start, base_rent_monthly: amount(s.rent) }))
  if (f.rent && steps.some((s) => !s.effective_start || !Number.isFinite(s.base_rent_monthly))) return { error: 'Enter a start date and an amount for every rent.' }
  if (f.cam && (!f.camStart || !Number.isFinite(amount(f.camAmount)))) return { error: 'Enter a start date and an amount for CAM. Enter 0 to stop it.' }
  if (f.end && !f.newEnd) return { error: 'Enter the new end date.' }
  return { body: {
    version, kind: f.kind, rent_steps: f.rent ? steps : null,
    cam: f.cam ? { effective_start: f.camStart, amount_monthly: amount(f.camAmount) } : null, new_end_date: f.end ? f.newEnd : null,
  } }
}

/** 2027-01, 2027-02, 2027-04 -> [2027-01..2027-02], [2027-04]. Input is in order. */
export function monthSpans(periods: string[]): { from: string; to: string }[] {
  const index = (p: string) => Number(p.slice(0, 4)) * 12 + Number(p.slice(5, 7))
  const out: { from: string; to: string }[] = []
  for (const p of periods) {
    const last = out.at(-1)
    if (last && index(p) === index(last.to) + 1) last.to = p
    else out.push({ from: p, to: p })
  }
  return out
}
