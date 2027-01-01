import { formatCurrency } from '../../lib/format'

// Pure helpers for ChangeTerms.tsx. The server (server/lib/lease-change.ts) checks everything that matters.
export interface LeaseConcession {
  id: string; charge_type: string; kind: string; value: number | null; period_start: string; period_end: string; superseded_at: string | null
}
export interface ChangeLease {
  id: string; version: number; start_date: string; end_date: string; base_rent_monthly: number; cam_estimate_monthly: number
  lease_rent_schedule?: { id: string; effective_start: string; base_rent_monthly: number; superseded_at: string | null }[]
  lease_concessions?: LeaseConcession[]
}
export interface ChangeForm {
  kind: '' | 'amendment' | 'correction'
  rent: boolean; steps: { start: string; rent: string }[]
  cam: boolean; camStart: string; camAmount: string
  free: boolean; freePeriods: { from: string; to: string }[]; freeRemove: string[]
  end: boolean; newEnd: string
}
export interface ChangeBody {
  version: number
  kind: 'amendment' | 'correction'
  rent_steps: { effective_start: string; base_rent_monthly: number }[] | null
  cam: { effective_start: string; amount_monthly: number } | null
  free_rent: { add: { period_start: string; period_end: string }[]; remove: string[] } | null
  concession_ids: string[]
  rent_ids: string[]
  new_end_date: string | null
}

const byStart = (a: LeaseConcession, b: LeaseConcession) => a.period_start.localeCompare(b.period_start)
export const activeConcessions = (lease: Pick<ChangeLease, 'lease_concessions'>) => (lease.lease_concessions ?? []).filter((c) => c.superseded_at === null).sort(byStart)
/** What this form can remove: base rent waived in full. Partial reductions come from a loaded lease and stay. */
export const freeRentOnFile = (lease: Pick<ChangeLease, 'lease_concessions'>) => activeConcessions(lease).filter((c) => c.charge_type === 'rent' && c.kind === 'full_waiver')

export function concessionText(c: Pick<LeaseConcession, 'charge_type' | 'kind' | 'value'>): string {
  const what = { rent: 'Base rent', cam_estimate: 'CAM', all: 'Base rent and CAM' }[c.charge_type] ?? c.charge_type
  if (c.kind === 'full_waiver') return `${what} free`
  return c.kind === 'pct' ? `${what} ${Math.round(Number(c.value) * 10000) / 100}% off` : `${what} ${formatCurrency(Number(c.value))}/mo off`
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
    cam: false, camStart: from, camAmount: '', free: false, freePeriods: [{ from: '', to: '' }], freeRemove: [], end: false, newEnd: '',
  }
}

/** First argument: what the form opened with. The server refuses the change if any of it has moved on. */
export function buildChangeBody({ version, concession_ids, rent_ids }: { version: number; concession_ids: string[]; rent_ids: string[] }, f: ChangeForm): { body: ChangeBody } | { error: string } {
  if (!f.rent && !f.cam && !f.free && !f.end) return { error: 'Choose what is changing.' }
  if (f.kind === '') return { error: 'Choose why it is changing.' }
  const amount = (s: string) => (s.trim() === '' ? NaN : Number(s))
  const steps = f.steps.map((s) => ({ effective_start: s.start, base_rent_monthly: amount(s.rent) }))
  if (f.rent && steps.some((s) => !s.effective_start || !Number.isFinite(s.base_rent_monthly))) return { error: 'Enter a start date and an amount for every rent.' }
  if (f.cam && (!f.camStart || !Number.isFinite(amount(f.camAmount)))) return { error: 'Enter a start date and an amount for CAM. Enter 0 to stop it.' }
  const periods = f.freePeriods.filter((p) => p.from || p.to)
  if (f.free && (periods.some((p) => !p.from || !p.to) || (periods.length === 0 && f.freeRemove.length === 0))) return { error: 'Enter the first and last free day.' }
  if (f.end && !f.newEnd) return { error: 'Enter the new end date.' }
  return { body: {
    version, kind: f.kind, rent_steps: f.rent ? steps : null,
    cam: f.cam ? { effective_start: f.camStart, amount_monthly: amount(f.camAmount) } : null,
    free_rent: f.free ? { add: periods.map((p) => ({ period_start: p.from, period_end: p.to })), remove: f.freeRemove } : null,
    concession_ids, rent_ids, new_end_date: f.end ? f.newEnd : null,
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
