import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { loadStripe } from '@stripe/stripe-js'
import { portalApi } from '../lib/portal-api'
import { formatCurrency, formatDate } from '../../lib/format'
import type { Charge } from '../lib/portal-api'
import { chargesGate, singleLeaseId } from '../lib/charges'
import { pay, SecondPaymentError } from '../lib/pay-attempt'
import { payMemory } from '../lib/pay-memory'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Skeleton } from '../../components/ui/skeleton'
import { QueryState, StaleDataWarning } from '../../components/QueryState'

const stripePromise = loadStripe(import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY as string)
stripePromise.catch(() => {}) // a blocked script is reported when the tenant presses Pay (prepareToPay)

export function PortalPayNow() {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [step, setStep] = useState<'select' | 'processing' | 'done' | 'error'>('select')
  const [errorMsg, setErrorMsg] = useState('')
  const qc = useQueryClient()

  /** Set when this press found a payment that was made before: how that one stands. */
  const [earlier, setEarlier] = useState<string | null>(null)
  /** What was paid. The total above the Pay button follows the charges list, which can reload without them. */
  const [paidCents, setPaidCents] = useState(0)
  /** What is still processing, when the server asks whether to pay as well. */
  const [asking, setAsking] = useState<SecondPaymentError | null>(null)

  const meQuery = useQuery({ queryKey: ['portal-me'], queryFn: portalApi.getMe })
  const { data: meData } = meQuery
  const chargesQuery = useQuery({ queryKey: ['portal-charges'], queryFn: portalApi.getCharges })
  const { data: chargesData } = chargesQuery

  const charges = (chargesData?.data ?? []) as Charge[]
  // `charges` has no per-row paid/open column and `payments` isn't linked to a specific charge
  // (schema gap — see 2026-07-16 audit finding #7), so every charge the API returns for an
  // active lease is treated as payable, per Gabriel's 2026-07-18 ruling.
  const openCharges = charges
  const selectedCharges = openCharges.filter(ch => selected.has(ch.id))
  const totalCents = Math.round(selectedCharges.reduce((s, ch) => s + ch.amount, 0) * 100)
  const selectedLeaseId = singleLeaseId(selectedCharges)
  const spansMultipleLeases = selectedCharges.length > 0 && selectedLeaseId === null

  function toggleAll() {
    if (selected.size === openCharges.length) setSelected(new Set())
    else setSelected(new Set(openCharges.map(c => c.id)))
  }

  async function handlePay(yesTo?: string) {
    if (!meData?.tenant || totalCents < 50) return
    if (spansMultipleLeases) {
      setStep('error')
      setErrorMsg('Selected charges span more than one lease — pay each lease separately.')
      return
    }
    setStep('processing')
    setErrorMsg('')
    setAsking(null)

    const tenant = meData.tenant

    const leaseId = selectedLeaseId
    if (!leaseId) { setStep('error'); setErrorMsg('No lease found'); return }

    // The request id of this try is not kept here: this page can be rebuilt while a payment is on its way, and a new
    // id would be a second payment. pay() keeps it in the browser until the server says how the try ended.
    try {
      const result = await pay({
        tenantId: tenant.id, tenant, leaseId, chargeIds: selectedCharges.map(ch => ch.id), amountCents: totalCents,
        description: `Rent payment — ${selectedCharges.length} charge(s)`,
      }, { api: portalApi, stripe: stripePromise }, yesTo)
      setEarlier(result.deduped ? result.status : null)
      setPaidCents(totalCents)
      setStep('done')
      qc.invalidateQueries({ queryKey: ['portal-me'] })
      qc.invalidateQueries({ queryKey: ['portal-payments'] })
    } catch (err) {
      if (err instanceof SecondPaymentError) { setStep('select'); setAsking(err); return }
      setStep('error')
      setErrorMsg((err as Error).message)
    }
  }

  const unanswered = meData?.tenant ? payMemory.unanswered(meData.tenant.id) : []

  // A failed first load must not fall through to "no open charges - you are all caught up". Only the
  // select step is ever replaced (see chargesGate): the processing/done/error screens are never hidden
  // by the charges query state, and a failed background refetch with data kept does not block.
  if (chargesGate(step, { isError: chargesQuery.isError, data: chargesData }) === 'blocking') {
    return (
      <div className="p-6 max-w-2xl space-y-6">
        <h1 className="font-display text-2xl text-navy">Pay Now</h1>
        <QueryState
          query={chargesQuery}
          skeleton={(
            <div className="space-y-3" aria-busy="true" aria-label="Loading charges">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-2/3" />
            </div>
          )}
        >
          {null}
        </QueryState>
      </div>
    )
  }

  if (step === 'done') {
    const amount = formatCurrency(paidCents / 100)
    const [title, text] = earlier === null || earlier === 'pending' || earlier === 'processing'
      ? ['Payment Initiated', `${earlier === null ? '' : 'We already had this payment from your earlier try, and did not take it twice. '}Your ACH payment of ${amount} has been submitted. ACH payments typically settle in 3–5 business days. You will see the payment as "processing" in your payment history.`]
      : earlier === 'succeeded' ? ['Already Paid', `Your earlier payment of ${amount} for these charges went through. Nothing was taken now.`]
        : ['Payment Already Made', `We already have an earlier payment of ${amount} for these charges. Its status is “${earlier.replace(/_/g, ' ')}”. Nothing was taken now. Please contact management before you pay again.`]
    return (
      <div className="p-6 max-w-lg">
        <div className="bg-status-active/5 border border-status-active/30 rounded-lg p-6">
          <h2 className="font-display text-lg font-semibold text-status-active">{title}</h2>
          <p className="text-status-active mt-2 text-sm">{text}</p>
          <a href="/portal" className="mt-4 inline-block text-navy text-sm underline-offset-2 hover:underline">← Back to dashboard</a>
        </div>
      </div>
    )
  }

  return (
    <div className="p-6 max-w-2xl space-y-6">
      <h1 className="font-display text-2xl text-navy">Pay Now</h1>

      <StaleDataWarning query={chargesQuery} />

      {/* portal-me status only: makes a pending/failed profile read visible. Pay button logic is untouched. */}
      <QueryState query={meQuery} skeleton={<p className="text-xs text-status-neutral" aria-busy="true">Loading your account…</p>}>{null}</QueryState>

      {step === 'select' && !asking && unanswered.length > 0 && (
        <p role="status" className="rounded border border-border bg-gold/10 p-4 text-sm text-navy">
          {unanswered.length === 1 ? `A payment of ${formatCurrency(unanswered[0].amountCents / 100)}` : `${unanswered.length} payments`} you started here may still be processing.
          {' '}Check your payment history before you pay again. Choosing the same charges again asks about that same payment and does not pay twice.
        </p>
      )}

      {step === 'error' && (
        <div role="alert" className="bg-status-danger/5 border border-status-danger/30 rounded p-4 text-status-danger text-sm">{errorMsg}</div>
      )}

      <ConfirmDialog
        open={asking !== null} onOpenChange={(open) => { if (!open) setAsking(null) }}
        title="Pay this as well?"
        description={`${asking?.message ?? ''}. If you are trying that payment again, do not pay a second time: it will show in your payment history. Nothing was taken now.`}
        cancelLabel="Do not pay" confirmLabel={`Pay ${formatCurrency(totalCents / 100)} as well`}
        onConfirm={() => void handlePay(asking?.about)}
      />

      {openCharges.length === 0 ? (
        <div className="text-status-neutral text-sm">No open charges — you're all caught up!</div>
      ) : (
        <>
          <Card className="overflow-hidden">
            <div className="px-4 py-3 border-b border-border flex justify-between items-center">
              <span className="text-sm font-medium text-navy">Open Charges</span>
              <button onClick={toggleAll} disabled={step === 'processing'} className="text-xs text-navy underline-offset-2 hover:underline">
                {selected.size === openCharges.length ? 'Deselect all' : 'Select all'}
              </button>
            </div>
            {openCharges.map(ch => (
              <label key={ch.id} className="flex items-center gap-3 px-4 py-3 border-b border-border/50 hover:bg-parchment/50 cursor-pointer last:border-0">
                <input
                  type="checkbox"
                  checked={selected.has(ch.id)}
                  disabled={step === 'processing'}
                  onChange={() => {
                    const next = new Set(selected)
                    if (next.has(ch.id)) {
                      next.delete(ch.id)
                    } else {
                      next.add(ch.id)
                    }
                    setSelected(next)
                  }}
                  className="rounded"
                />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-navy">
                    {ch.description ?? ch.type.replace(/_/g, ' ')}
                  </p>
                  <p className="text-xs text-status-neutral">Due {formatDate(ch.due_date)}</p>
                </div>
                <span className="text-sm font-semibold text-navy">{formatCurrency(ch.amount)}</span>
              </label>
            ))}
          </Card>

          {selected.size > 0 && (
            <div className="pt-2 space-y-2">
              {spansMultipleLeases && (
                <p role="alert" className="text-sm text-status-danger">
                  Selected charges span more than one lease — pay each lease separately.
                </p>
              )}
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-navy">
                  Total: {formatCurrency(totalCents / 100)}
                </span>
                <Button
                  onClick={() => void handlePay()}
                  disabled={step === 'processing' || spansMultipleLeases}
                  className="px-6 py-2.5"
                >
                  {step === 'processing' ? 'Processing…' : `Pay ${formatCurrency(totalCents / 100)} via ACH`}
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      <p className="text-xs text-status-neutral">
        ACH payments are processed via Stripe. Funds are debited from your bank account within 3–5 business days.
      </p>
    </div>
  )
}
