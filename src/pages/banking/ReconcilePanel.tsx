// Agree one statement with the books to the cent, see what is outstanding, and finish it.
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { QueryState } from '../../components/QueryState'
import { Field } from '../../components/form/Field'
import { DateInput, TextInput } from '../../components/form/inputs'
import { ReasonButton } from './ReasonDialog'
import { centsText, dollars, errorText, typedCents } from './banking-helpers'

type Item = { kind: string; ref_id: string; item_date: string; description: string; amount_cents: number; payee?: string | null }
type Summary = {
  previous_date: string; opening_balance_cents: number; money_in_cents: number; money_out_cents: number; computed_closing_cents: number; unmatched_count: number; book_balance_cents: number
  outstanding_checks_cents: number; deposits_in_transit_cents: number; recorded_later_cents: number; starting_difference_cents: number
}
type Rec = {
  saved: { id: string; closing_balance_cents: number; status: 'open' | 'frozen'; frozen_by: string | null; frozen_at: string | null } | null
  summary: Summary; items: Item[]; file_balance_cents: number | null; log: { action: string; acted_by: string; reason: string | null; acted_at: string }[]
}
type Action = { what: 'save' | 'finish' | 'offset' } | { what: 'reopen'; reason: string }
const KINDS: [string, string][] = [['unmatched_bank_line', 'Bank lines not matched yet'], ['outstanding_check', 'Payments the bank has not cleared'], ['deposit_in_transit', 'Deposits not at the bank yet'], ['recorded_later', 'At the bank by this date, in the books later']]
const DONE = { save: 'Statement balance saved', finish: 'Reconciliation finished', reopen: 'Reconciliation reopened', offset: 'Cleared against each other' }

function Amount({ label, value, strong = false }: { label: string; value: number; strong?: boolean }) {
  return <div className={`flex justify-between gap-4 py-1.5 text-sm ${strong ? 'border-t border-border font-semibold' : ''}`}><dt className="text-foreground">{label}</dt><dd className="font-mono text-foreground">{dollars(value)}</dd></div>
}

export function ReconcilePanel({ accountId, date, onDate, onChanged }: { accountId: string; date: string; onDate: (d: string) => void; onChanged: () => void }) {
  const q = useQuery({ queryKey: ['banking', 'rec', accountId, date], queryFn: () => api.get<{ data: Rec }>(`/banking/accounts/${accountId}/reconciliation?statement_date=${date}`), enabled: /^\d{4}-\d{2}-\d{2}$/.test(date) })
  const [typed, setTyped] = useState<{ date: string; text: string } | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const rec = q.data?.data
  const saved = rec?.saved ?? null
  const frozen = saved?.status === 'frozen'
  const known = saved?.closing_balance_cents ?? rec?.file_balance_cents ?? null
  const text = typed?.date === date ? typed.text : known === null ? '' : centsText(known)
  const cents = typedCents(text)

  const act = useMutation({
    mutationFn: async (a: Action) => {
      if (a.what === 'reopen') return api.post(`/banking/reconciliations/${saved?.id}/reopen`, { reason: a.reason })
      if (a.what === 'offset') return api.post(`/banking/accounts/${accountId}/matches`, { transaction_ids: [], item_ids: [...picked] })
      const r = await api.post<{ data: { id: string } }>(`/banking/accounts/${accountId}/reconciliation`, { statement_date: date, closing_balance: centsText(cents ?? 0) })
      return a.what === 'finish' ? api.post(`/banking/reconciliations/${r.data.id}/freeze`, { closing_balance_cents: cents }) : r
    },
    onSuccess: (_r, a) => { toast.success(DONE[a.what]); setPicked(new Set()); setTyped(null); onChanged() },
    onError: (e) => { toast.error(errorText(e)); onChanged() },
  })

  const s = rec?.summary
  const shouldBe = s ? s.book_balance_cents - s.outstanding_checks_cents - s.deposits_in_transit_cents + s.recorded_later_cents : 0
  const missing = s && cents !== null ? cents - s.computed_closing_cents : 0
  const unexplained = s && cents !== null ? cents - shouldBe : 0
  const agrees = !!s && cents !== null && missing === 0 && unexplained === 0 && s.unmatched_count === 0
  const chosen = rec?.items.filter((i) => picked.has(i.ref_id)) ?? []
  const together = chosen.reduce((a, i) => a + i.amount_cents, 0)
  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-6">
        <div className="grid gap-x-4 sm:grid-cols-2">
          <Field label="Statement date" htmlFor="rec-date"><DateInput id="rec-date" value={date} onChange={(e) => { setPicked(new Set()); onDate(e.target.value) }} /></Field>
          <Field label="Ending balance on the statement" htmlFor="rec-balance" hint={!saved && rec?.file_balance_cents != null ? 'From the imported file; check it against the statement.' : undefined} error={text && cents === null ? 'Enter an amount like 1234.56' : undefined}>
            <TextInput id="rec-balance" inputMode="decimal" className="font-mono" disabled={frozen} value={text} onChange={(e) => setTyped({ date, text: e.target.value })} />
          </Field>
        </div>
        <QueryState query={q}>
          {s && (
            <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
              <dl aria-label="Bank">
                <Amount label={`Balance on ${formatDate(s.previous_date)}`} value={s.opening_balance_cents} /><Amount label="Money in" value={s.money_in_cents} /><Amount label="Money out" value={s.money_out_cents} />
                <Amount label="Imported lines end at" value={s.computed_closing_cents} strong />
              </dl>
              <dl aria-label="Books">
                <Amount label="Balance in the books" value={s.book_balance_cents} /><Amount label="Add back payments not cleared" value={-s.outstanding_checks_cents} /><Amount label="Less deposits not at the bank" value={-s.deposits_in_transit_cents} />
                {s.recorded_later_cents !== 0 && <Amount label="In the books after this date" value={s.recorded_later_cents} />}
                <Amount label="The bank should show" value={shouldBe} strong />
              </dl>
            </div>
          )}
          {s && !frozen && cents !== null && (
            <ul className="mt-4 list-disc space-y-1 pl-5 text-sm text-status-danger" aria-label="What is left">
              {missing !== 0 && <li>The statement and the imported lines differ by {dollars(missing)}. A line is missing or extra: import the whole period again.</li>}
              {s.unmatched_count > 0 && <li>{s.unmatched_count} bank line{s.unmatched_count === 1 ? ' is' : 's are'} not matched yet.</li>}
              {s.starting_difference_cents !== 0 && <li>The starting balance is off by {dollars(s.starting_difference_cents)}. List what was outstanding then, under Setup.</li>}
              {missing === 0 && s.unmatched_count === 0 && s.starting_difference_cents === 0 && unexplained !== 0 && <li>{dollars(unexplained)} is unexplained.</li>}
              {agrees && <li className="text-status-active">Everything agrees to the cent.</li>}
            </ul>
          )}
          {frozen && saved && <p className="mt-4 text-sm text-foreground"><Badge tone="active">Finished</Badge> by {saved.frozen_by} on {formatDate(saved.frozen_at)}</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            {!frozen && <Button disabled={!agrees || act.isPending} onClick={() => act.mutate({ what: 'finish' })}>Finish reconciliation</Button>}
            {!frozen && <Button variant="ghost" disabled={cents === null || act.isPending || cents === saved?.closing_balance_cents} onClick={() => act.mutate({ what: 'save' })}>Save balance for later</Button>}
            {frozen && <ReasonButton label="Reopen…" title="Reopen this reconciliation?" confirmLabel="Reopen" pending={act.isPending} description="Its matches can be changed until it is finished again. Why is it being reopened?" onConfirm={(reason) => act.mutate({ what: 'reopen', reason })} />}
          </div>
        </QueryState>
      </Card>
      {KINDS.map(([kind, title]) => {
        const rows = rec?.items.filter((i) => i.kind === kind) ?? []
        if (!rows.length) return null
        const selectable = !frozen && (kind === 'outstanding_check' || kind === 'deposit_in_transit')
        return (
          <Card key={kind} className="p-4 sm:p-6">
            <h2 className="flex justify-between gap-3 text-base font-semibold text-foreground"><span>{title}</span><span className="font-mono">{dollars(rows.reduce((a, i) => a + i.amount_cents, 0))}</span></h2>
            <ul className="mt-2 divide-y divide-border">
              {rows.map((i) => (
                <li key={i.ref_id}>
                  <label className="flex items-center gap-3 py-2 text-sm">
                    {selectable && <input type="checkbox" className="size-4 shrink-0 accent-navy" checked={picked.has(i.ref_id)} onChange={() => { const n = new Set(picked); if (!n.delete(i.ref_id)) n.add(i.ref_id); setPicked(n) }} />}
                    <span className="min-w-0 flex-1 break-words text-foreground">{i.payee && !i.description.includes(i.payee) ? `${i.payee}, ` : ''}{i.description} <span className="text-muted-foreground">{formatDate(i.item_date)}</span></span><span className="font-mono text-foreground">{dollars(i.amount_cents)}</span>
                  </label>
                </li>
              ))}
            </ul>
          </Card>
        )
      })}
      {chosen.length > 0 && (
        <Card className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
          <span className="text-foreground">{chosen.length} chosen, together {dollars(together)}. Entries that cancel each other out, and will never reach the bank, add up to zero.</span>
          <Button disabled={together !== 0 || chosen.length < 2 || act.isPending} onClick={() => act.mutate({ what: 'offset' })}>Clear them against each other</Button>
        </Card>
      )}
      {!!rec?.log.length && (
        <Card className="p-4 sm:p-6">
          <h2 className="text-base font-semibold text-foreground">History</h2>
          <ul className="mt-2 space-y-1 text-sm text-muted-foreground">{rec.log.map((l) => <li key={l.acted_at + l.action}>{formatDate(l.acted_at)}: {l.action === 'frozen' ? 'finished' : 'reopened'} by {l.acted_by}{l.reason ? `, ${l.reason}` : ''}</li>)}</ul>
        </Card>
      )}
    </div>
  )
}
