import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { runExclusive } from '../../lib/run-exclusive'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { TrueUpConfirmDescription } from './TrueUpConfirmDescription'
import { OtherChargesReview } from './OtherChargesReview'
import { otherChargesToReview, type OtherChargesToReview } from './other-charges'
import { CostChangesNotice } from './CostChangesNotice'
import { PriorEstimatesDialog } from './PriorEstimatesDialog'
import { priorEstimatesState } from './prior-estimates'
import { PageHeader } from '../../components/PageHeader'
import { StatusBadge } from '../../components/StatusBadge'
import { Field } from '../../components/form/Field'
import { NumberInput, Select } from '../../components/form/inputs'
import { formatCurrency } from '../../lib/format'
import type { CAMReconciliation, Property } from '../../types'

type CAMRow = CAMReconciliation & {
  leases: {
    tenants: { name: string } | null
    units: { suite: string; properties: { name: string } | null } | null
  } | null
}

// GET /cam/pool: the server-computed CAM pool for a property/year (audit finding
// cam-denominator-client-snapshot). Display + which leases to reconcile only: /cam/calculate
// recomputes the denominator and recoverable total itself and ignores anything the page sends.
type ShareBasis = 'lease_stated_pct' | 'premises_rsf_over_denominator'
type CamPoolLease = {
  lease_id: string; status: string; rent_type: string; sf: number; overlap_days: number; weighted_sf: number
  stated_share_pct: number | null; computed_share_pct: number | null
  share_basis: ShareBasis | null; annual_share_pct: number | null; effective_share_pct: number | null
  share_error: string | null; warnings: string[]
  /** 0026: categories passed through (null = all) and the not-reconciled flag with its reason. */
  recoverable_categories?: string[] | null; cam_reconciled?: boolean; cam_exclusion_reason?: string | null
}
type CamPool = {
  recoverable_total: number
  recoverable_count: number
  days_in_year: number
  weighted_leased_sf: number
  // CAM ruling 2026-11-08: Proportionate Share = the lease-stated %, else premises SF / this
  // building/project rentable SF (properties.cam_denominator_rsf). The landlord carries vacancy.
  denominator_rsf: number | null
  peak_leased_sf: number
  /** Pool-level, non-blocking (e.g. concurrent stated shares totalling more than 100%). */
  warnings: string[]
  leases: CamPoolLease[]
}

const pct = (f: number | null | undefined) => (f == null ? '—' : `${(f * 100).toFixed(2)}%`)
const SHARE_BASIS_LABEL: Record<ShareBasis, string> = {
  lease_stated_pct: 'Stated in lease',
  premises_rsf_over_denominator: 'Premises SF / building RSF',
}
const RECOVERY_BASIS_LABEL: Record<NonNullable<CAMReconciliation['recovery_basis']>, string> = {
  full_pro_rata: 'Full share',
  above_expense_stop: 'Above expense stop',
  none_gross: 'Gross (none)',
  above_base_year: 'Above base year',
}

const currentYear = new Date().getFullYear()

export function CAMList() {
  const qc = useQueryClient()

  const [propertyId, setPropertyId] = useState<string>('')
  const [year, setYear] = useState<number>(currentYear - 1)
  const [calculating, setCalculating] = useState(false)
  const [calcError, setCalcError] = useState<string | null>(null)
  const [calcWarnings, setCalcWarnings] = useState<string[]>([])
  const [approvingId, setApprovingId] = useState<string | null>(null)
  const [confirmRow, setConfirmRow] = useState<CAMRow | null>(null)
  // Row shown in the dialog text. Set alongside confirmRow but NOT cleared on close, so the text
  // doesn't blank during the exit animation.
  const [dialogRow, setDialogRow] = useState<CAMRow | null>(null)
  // 0040: the draft whose outside-the-app estimates are being entered.
  const [priorRow, setPriorRow] = useState<CAMRow | null>(null)
  // Charges ('other', utilities) the server wants a person to rule out before this draft is billed.
  // Kept on close, like dialogRow, so the text doesn't blank during the exit animation.
  const [review, setReview] = useState<{ row: CAMRow; list: OtherChargesToReview } | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  // Synchronous in-flight guard (state updates are async, so a fast double click could slip past `approvingId`).
  const approveInFlight = useRef(false)

  // ── Properties list ────────────────────────────────────────────────────────
  const { data: properties } = useQuery({
    queryKey: ['properties'],
    queryFn: () => api.listAll<Property>('/properties'),
  })

  // ── Recoverable expense total for selected property/year ───────────────────
  // Computed server-side over EVERY matching expense: GET /expenses returns one 50-row page, so a
  // browser-side sum silently under-stated this figure for every tenant's true-up. Keyed under
  // 'expenses' so ExpensesList's invalidateQueries(['expenses']) refreshes it after an edit.
  const yearValid = Number.isInteger(year) && year >= 2000 && year <= currentYear
  const recoverable = useQuery({
    queryKey: ['expenses', 'cam-recoverable', propertyId, year],
    queryFn: () =>
      api.get<{ data: { total: number; count: number } }>(
        `/cam/recoverable-expenses?property_id=${encodeURIComponent(propertyId)}&year=${year}`
      ).then(r => r.data),
    enabled: !!propertyId && yearValid,
  })

  // ── Server-computed CAM pool (denominator + leases in effect during the year) ──
  // Keyed under 'expenses' like the recoverable total so an expense edit refreshes it too.
  const pool = useQuery({
    queryKey: ['expenses', 'cam-pool', propertyId, year],
    queryFn: () =>
      api.get<{ data: CamPool }>(
        `/cam/pool?property_id=${encodeURIComponent(propertyId)}&year=${year}`
      ).then(r => r.data),
    enabled: !!propertyId && yearValid,
  })

  // ── All CAM reconciliations ────────────────────────────────────────────────
  const { data: camRows } = useQuery({
    queryKey: ['cam'],
    queryFn: () => api.get<{ data: CAMRow[] }>('/cam').then(r => r.data),
  })

  // ── Derived values ─────────────────────────────────────────────────────────
  const poolReady = pool.isSuccess && !pool.isFetching
  const poolLeases = pool.data?.leases ?? []
  const reconciledLeases = poolLeases.filter(l => l.cam_reconciled !== false)
  const weightedLeasedSF = pool.data?.weighted_leased_sf ?? 0
  const denominatorRSF = pool.data?.denominator_rsf ?? null

  // Only a loaded, current total may be sent to /cam/calculate — never a loading/failed/stale one.
  const recoverableReady = recoverable.isSuccess && !recoverable.isFetching
  const recoverableTotal = recoverable.data?.total ?? 0

  // ── Filtered table rows ────────────────────────────────────────────────────
  const filteredRows = (camRows ?? []).filter(row => {
    if (propertyId) {
      const propName = properties?.find(p => p.id === propertyId)?.name
      if (row.leases?.units?.properties?.name !== propName) return false
    }
    if (year && row.reconciliation_year !== year) return false
    return true
  })

  // ── Calculate reconciliation ───────────────────────────────────────────────
  async function handleCalculate() {
    if (!propertyId || !recoverableReady || !poolReady || reconciledLeases.length === 0) return
    setCalcError(null)
    setCalcWarnings([])
    setCalculating(true)
    try {
      // One request per lease in the server's pool; the server computes the denominator and the
      // recoverable total. allSettled: a lease the server refuses (e.g. modified-gross with no
      // expense stop) must not hide the results of the others.
      const results = await Promise.allSettled(
        // 0026: a lease marked not CAM-reconciled is skipped (the server would 422 it anyway).
        reconciledLeases.map(l =>
          api.post<{ data: CAMReconciliation; warnings?: string[] }>('/cam/calculate', {
            lease_id: l.lease_id,
            reconciliation_year: year,
          })
        )
      )
      await qc.invalidateQueries({ queryKey: ['cam'] })
      const warned = results.flatMap(r => (r.status === 'fulfilled' ? r.value.warnings ?? [] : []))
      if (warned.length > 0) setCalcWarnings(warned)
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (failed.length > 0) {
        const reasons = [...new Set(failed.map(f => (f.reason instanceof Error ? f.reason.message : 'Calculation failed.')))]
        setCalcError(`${failed.length} of ${results.length} lease(s) not calculated: ${reasons.join(' | ')}`)
      }
    } catch (err) {
      setCalcError(err instanceof Error ? err.message : 'Calculation failed.')
    } finally {
      setCalculating(false)
    }
  }

  // ── Approve & bill ─────────────────────────────────────────────────────────
  // reviewed: the charges a person has just confirmed were not billed toward the pool. The first attempt never
  // carries them: the server answers with the list, and only the review dialog sends its ids back.
  async function handleApprove(row: CAMRow, reviewed?: OtherChargesToReview) {
    await runExclusive(approveInFlight, async () => {
      setApprovingId(row.id)
      let toReview: OtherChargesToReview | null = null
      try {
        const res = await api.post<{ success?: boolean; true_up_amount: number; message?: string }>(`/cam/${row.id}/approve`,
          reviewed ? { reviewed_other_charge_ids: reviewed.charges.map(ch => ch.id) } : {})
        await Promise.all([
          qc.invalidateQueries({ queryKey: ['cam'] }),
          qc.invalidateQueries({ queryKey: ['ar-aging'] }),
          qc.invalidateQueries({ queryKey: ['charges'] }),
        ])
        // REFUTE F4: only a positive true-up posts a charge. A credit is flagged for manual handling
        // and a balanced draft posts nothing; the server's own message says which.
        toast.success(res.true_up_amount > 0
          ? 'True-up approved and posted to the tenant ledger'
          : (res.message ?? 'Approved; no charge was posted'))
      } catch (err) {
        const list = otherChargesToReview(err)
        if (list && reviewed) {
          // Never swapped in under the button just clicked: the new list gets its own fresh approval.
          toast.error('The charges on this lease changed while you were reviewing them. Nothing was posted. Approve again to see the current list.')
        } else if (list) {
          toReview = list
          setReview({ row, list })
        } else {
          toast.error(err instanceof Error ? err.message : 'Approve failed.')
        }
      } finally {
        // Closed on failure too: re-posting a ledger charge must be a fresh, deliberate click.
        setApprovingId(null)
        setConfirmRow(null)
        setReviewOpen(toReview !== null)
      }
    })
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  const canCalculate = !!propertyId && recoverableReady && poolReady && reconciledLeases.length > 0 && !calculating

  return (
    <div>
      <PageHeader title="CAM Reconciliation" />
      <CostChangesNotice />

      {/* ── Part 1: Run Reconciliation ── */}
      <div className="bg-white rounded-lg border border-border p-6 mb-6">
        <h2 className="text-base font-semibold text-foreground mb-4">Run Reconciliation</h2>

        <div className="grid grid-cols-2 gap-4 mb-4">
          <Field label="Property" htmlFor="cam-property" required>
            <Select
              id="cam-property"
              value={propertyId}
              onChange={e => { setPropertyId(e.target.value); setCalcError(null) }}
            >
              <option value="">— Select property —</option>
              {(properties ?? []).map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          </Field>

          <Field label="Reconciliation Year" htmlFor="cam-year" required>
            <NumberInput
              id="cam-year"
              value={year}
              min={2000}
              max={currentYear}
              onChange={e => { setYear(Number(e.target.value)); setCalcError(null) }}
            />
          </Field>
        </div>

        {/* Summary line */}
        {propertyId && (
          <div className="mb-4">
            <p className="text-sm text-foreground">
              <span className="font-medium">Total recoverable expenses ({year}):</span>{' '}
              <span className="font-mono">{recoverableReady ? formatCurrency(recoverableTotal) : '…'}</span>
              {' · '}
              <span className="font-medium">Share denominator:</span>{' '}
              <span className="font-mono">
                {!poolReady ? '…' : denominatorRSF != null ? `${Math.round(denominatorRSF).toLocaleString()} rentable SF` : 'not entered'}
              </span>
              <span className="text-xs text-muted-foreground"> (building/project RSF per the lease form; landlord carries vacancy)</span>
              {' · '}
              <span className="font-medium">Avg leased SF:</span>{' '}
              <span className="font-mono">{poolReady ? Math.round(weightedLeasedSF).toLocaleString() : '…'}</span>
              <span className="text-xs text-muted-foreground"> (occupancy-weighted for {year}; display only)</span>
              {' · '}
              <span className="font-medium">Leases in pool:</span>{' '}
              <span className="font-mono">{poolReady ? poolLeases.length : '…'}</span>
            </p>

            {recoverable.isError && (
              <p className="text-xs text-status-danger mt-1">
                Could not load recoverable expenses — calculation is disabled until they load.
              </p>
            )}

            {recoverableReady && recoverableTotal === 0 && (
              <p className="text-xs text-amber-600 mt-1">
                No recoverable expenses logged for this property/year — add them in Expenses (mark "Recoverable via CAM").
              </p>
            )}

            {pool.isError && (
              <p className="text-xs text-status-danger mt-1">
                Could not load the CAM pool — calculation is disabled until it loads.
              </p>
            )}

            {poolReady && (pool.data?.warnings ?? []).map(w => (
              <p key={w} className="text-xs text-amber-600 mt-1">{w}</p>
            ))}

            {poolReady && denominatorRSF == null && (
              <p className="text-xs text-amber-600 mt-1">
                No CAM denominator (rentable SF) on this property — only leases with a stated Proportionate Share can be reconciled. Enter it on the property.
              </p>
            )}

            {poolReady && poolLeases.length > 0 && (
              <table className="mt-3 min-w-full text-xs">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    {['Lease', 'SF', 'Days', 'Share basis', 'Stated', 'Computed', 'Applied'].map(h => (
                      <th key={h} className="pr-4 py-1 font-medium">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {poolLeases.map(l => (
                    <tr key={l.lease_id} className="align-top">
                      <td className="pr-4 py-1 font-mono">{l.lease_id.slice(0, 8)}</td>
                      <td className="pr-4 py-1 font-mono">{Math.round(l.sf).toLocaleString()}</td>
                      <td className="pr-4 py-1 font-mono">{l.overlap_days}/{pool.data?.days_in_year}</td>
                      <td className="pr-4 py-1">
                        {l.cam_reconciled === false
                          ? <span className="text-muted-foreground">Not CAM-reconciled{l.cam_exclusion_reason ? `: ${l.cam_exclusion_reason}` : ''}</span>
                          : l.share_basis ? SHARE_BASIS_LABEL[l.share_basis] : <span className="text-status-danger">{l.share_error ?? 'No basis'}</span>}
                        {l.cam_reconciled !== false && l.recoverable_categories && (
                          <p className="text-muted-foreground">Recovers: {l.recoverable_categories.join(', ')}</p>
                        )}
                        {l.warnings.map(w => <p key={w} className="text-amber-600">{w}</p>)}
                      </td>
                      <td className="pr-4 py-1 font-mono">{pct(l.stated_share_pct)}</td>
                      <td className="pr-4 py-1 font-mono">{pct(l.computed_share_pct)}</td>
                      <td className="pr-4 py-1 font-mono">{pct(l.effective_share_pct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {poolReady && poolLeases.length === 0 && (
              <p className="text-xs text-muted-foreground mt-1">
                No leases in effect on this property during {year} — cannot calculate.
              </p>
            )}
          </div>
        )}

        {calcError && (
          <p className="text-sm text-status-danger mb-3">{calcError}</p>
        )}

        {calcWarnings.length > 0 && (
          <div className="text-sm text-amber-600 mb-3">
            {calcWarnings.map(w => <p key={w}>{w}</p>)}
          </div>
        )}

        <button
          onClick={handleCalculate}
          disabled={!canCalculate}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors
            ${canCalculate
              ? 'bg-primary text-white hover:bg-primary/90'
              : 'bg-muted text-muted-foreground cursor-not-allowed'
            }`}
        >
          {calculating && (
            <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4l3-3-3-3v4a8 8 0 00-8 8h4z" />
            </svg>
          )}
          {calculating ? 'Calculating…' : 'Calculate Reconciliation'}
        </button>
      </div>

      {/* ── Part 2: Reconciliations table ── */}
      <div className="bg-white rounded-lg border border-border overflow-hidden">
        <div className="px-6 py-4 border-b border-border">
          <h2 className="text-base font-semibold text-foreground">
            Reconciliations
            {propertyId && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">
                — {properties?.find(p => p.id === propertyId)?.name ?? ''} · {year}
              </span>
            )}
          </h2>
        </div>

        <table className="min-w-full divide-y divide-border text-sm">
          <thead className="bg-muted">
            <tr>
              {['Property', 'Suite', 'Tenant', 'Year', 'Pro-rata %', 'Basis', 'Est. Paid', 'Actual Owed', 'True-Up', 'Status', 'Action'].map(h => (
                <th key={h} className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {filteredRows.length === 0 && (
              <tr>
                <td colSpan={11} className="px-4 py-8 text-center text-muted-foreground">
                  No reconciliations yet. Run one above.
                </td>
              </tr>
            )}
            {filteredRows.map(row => {
              const trueUp = row.true_up_amount
              const isCredit = trueUp < 0
              const isApproving = approvingId === row.id
              const prior = priorEstimatesState(row)

              return (
                <tr key={row.id} className="hover:bg-muted">
                  <td className="px-4 py-3 font-medium text-foreground">
                    {row.leases?.units?.properties?.name ?? '—'}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {row.leases?.units?.suite ?? '—'}
                  </td>
                  <td className="px-4 py-3 text-foreground">
                    {row.leases?.tenants?.name ?? '—'}
                  </td>
                  <td className="px-4 py-3 text-foreground">
                    {row.reconciliation_year}
                  </td>
                  <td className="px-4 py-3 font-mono text-foreground">
                    {(row.tenant_pro_rata_share_pct * 100).toFixed(2)}%
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {/* NULL basis = pre-0021 (leased SF) or a refused recalculation (REFUTE H2); approve 409s both. */}
                    {row.share_basis ? SHARE_BASIS_LABEL[row.share_basis] : 'No valid basis: recalculate'}
                    {row.recovery_basis && <span> · {RECOVERY_BASIS_LABEL[row.recovery_basis]}</span>}
                    {row.status === 'draft' && prior === 'recalculate' && row.share_basis && <p className="text-amber-600">Recalculate before approving</p>}
                    {row.basis_warnings && <p className="text-amber-600">{row.basis_warnings}</p>}
                  </td>
                  <td className="px-4 py-3 font-mono text-foreground">
                    {formatCurrency(row.estimated_cam_paid)}
                    {row.status === 'draft' && (prior === 'needed' || prior === 'answered') && (
                      <button
                        type="button"
                        onClick={() => setPriorRow(row)}
                        className={`block text-left text-xs font-sans underline ${prior === 'answered' ? 'text-muted-foreground' : 'text-status-danger'}`}
                      >
                        {prior === 'answered'
                          ? `Includes ${formatCurrency(Number(row.prior_system_estimates))} billed outside the app`
                          : 'Enter estimates and escrows billed in QuickBooks'}
                      </button>
                    )}
                  </td>
                  <td className="px-4 py-3 font-mono text-foreground">
                    {formatCurrency(row.actual_cam_owed)}
                  </td>
                  <td className={`px-4 py-3 font-mono font-semibold ${isCredit ? 'text-status-active' : trueUp > 0 ? 'text-status-danger' : 'text-foreground'}`}>
                    {formatCurrency(Math.abs(trueUp))}
                    {isCredit && <span className="ml-1 text-xs font-normal">(credit)</span>}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={row.status} />
                  </td>
                  <td className="px-4 py-3">
                    {row.status === 'draft' ? (
                      <button
                        onClick={() => { setDialogRow(row); setConfirmRow(row) }}
                        disabled={isApproving || prior === 'needed' || prior === 'recalculate'}
                        title={prior === 'needed' ? 'Enter the estimates and escrows billed in QuickBooks first' : prior === 'recalculate' ? 'Recalculate this draft first' : undefined}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors
                          ${isApproving || prior === 'needed' || prior === 'recalculate'
                            ? 'bg-muted text-muted-foreground cursor-not-allowed'
                            : 'bg-status-active text-white hover:bg-status-active/90'
                          }`}
                      >
                        {isApproving && (
                          <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4l3-3-3-3v4a8 8 0 00-8 8h4z" />
                          </svg>
                        )}
                        {isApproving ? 'Billing…' : 'Approve & Bill'}
                      </button>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {row.billed_date ? new Date(row.billed_date).toLocaleDateString() : '—'}
                      </span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {priorRow && <PriorEstimatesDialog key={priorRow.id} row={priorRow} onClose={() => setPriorRow(null)} />}

      <ConfirmDialog
        open={confirmRow !== null}
        onOpenChange={(open) => { if (!open) setConfirmRow(null) }}
        title="Approve & bill this true-up?"
        description={dialogRow && <TrueUpConfirmDescription row={dialogRow} />}
        confirmLabel="Approve & Bill"
        pendingLabel="Billing…"
        pending={confirmRow !== null && approvingId === confirmRow.id}
        onConfirm={() => { if (confirmRow) void handleApprove(confirmRow) }}
      />

      <ConfirmDialog
        open={reviewOpen}
        onOpenChange={setReviewOpen}
        title="Was any of these billed toward the expenses in this true-up?"
        description={review && <OtherChargesReview row={review.row} list={review.list} />}
        cancelLabel="Yes or not sure: do not bill"
        confirmLabel="None toward these expenses: approve & bill"
        destructive
        pendingLabel="Billing…"
        pending={review !== null && approvingId === review.row.id}
        onConfirm={() => { if (review) void handleApprove(review.row, review.list) }}
      />
    </div>
  )
}
