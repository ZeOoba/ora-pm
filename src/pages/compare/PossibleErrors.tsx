// What the detectors ask about our own ledger. Read-only: a person decides and posts any correction.
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { dollars } from '../books/opening-balance-helpers'
import { monthName } from './compare-helpers'
import type { Finding } from '../../../server/lib/rebuild/detectors'

type Row = Omit<Finding, 'entries'> & { entries: { id: string; entry_date: string; memo: string }[] }
const TITLE: Record<string, string> = {
  distribution_as_expense: 'Owner distribution in expenses', deposit_as_income: 'Security deposit in income', loan_in_operating_costs: 'Loan payment in operating costs',
  capital_work_expensed: 'Capital work in expenses', duplicate_bill: 'Bill booked twice', affiliate_transfer: 'Transfer between companies', missing_recurring: 'Monthly item missing', manager_disagrees: 'Manager statement disagrees',
}

export function PossibleErrors({ month }: { month: string }) {
  const year = month.slice(0, 4)
  const from = `${year}-01-01`
  const q = useQuery({ queryKey: ['compare', 'findings', year, month], queryFn: () => api.get<{ data: Row[] }>(`/compare/findings?from=${from}&to=${month}-01`) })
  const entities = useQuery({ queryKey: ['gl', 'entities'], queryFn: () => api.get<{ data: { id: string; name: string }[] }>('/gl/entities') })
  const name = (id: string) => entities.data?.data.find((e) => e.id === id)?.name ?? ''
  if (q.isLoading) return <p className="text-sm text-muted-foreground">Checking the books…</p>
  if (q.isError || !q.data) return <Card className="space-y-3 p-6"><p className="text-sm text-status-danger">{q.error?.message ?? 'The books could not be checked'}</p><Button variant="ghost" onClick={() => void q.refetch()}>Try again</Button></Card>
  const rows = [...q.data.data].sort((a, b) => b.confidence - a.confidence)
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">January to {monthName(month)}, every company. These are questions, not corrections. Nothing is posted from this page.</p>
      {rows.length === 0 && <Card className="p-6"><p className="text-sm text-foreground">Nothing looks wrong. This checks for known patterns only.</p></Card>}
      {rows.map((f) => (
        <Card key={f.id} className="space-y-3 p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold text-foreground">{TITLE[f.detector]}: <span className="font-mono">{dollars(f.amount_cents)}</span></h2>
            <p className="text-sm text-muted-foreground">{name(f.company)}, {monthName(f.month)} · {f.confidence >= 0.8 ? 'likely' : 'worth a look'}</p>
          </div>
          <p className="text-sm text-foreground">{f.explanation}</p>
          {f.entries.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">{f.entries.map((e) => <li key={e.id} className="break-words">{e.entry_date}: {e.memo}</li>)}</ul>}
          {f.needs && <p className="text-sm text-muted-foreground">Check first: {f.needs}.</p>}
          {f.proposed && (
            <div className="rounded-md border border-border p-3 text-sm">
              <p className="mb-2 text-foreground">Suggested entry for {name(f.proposed.company)}, {f.proposed.date}</p>
              {f.proposed.lines.map((l, i) => (
                <div key={i} className="flex justify-between gap-3"><span className={l.credit_cents ? 'pl-4' : ''}>{l.account}</span><span className="font-mono">{l.debit_cents ? `${dollars(l.debit_cents)} debit` : `${dollars(l.credit_cents)} credit`}</span></div>
              ))}
            </div>
          )}
        </Card>
      ))}
    </div>
  )
}
