// Books › Month-end close. One screen for every company: what is done, what is blocking and when each
// month closed. The database runs the checks and refuses a sign-off that is not ready (migration 0049);
// this page shows them and links each open one to the page that fixes it.
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { PageHeader } from '../../components/PageHeader'
import { QueryState } from '../../components/QueryState'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { CompanyClose } from './CompanyClose'
import { RecurringEntries } from './RecurringEntries'
import { CHECK_LABEL, CHECK_TONE, STATUS_LABEL, STATUS_TONE, TARGET_DAYS, closedText, fixLink, lastMonth, monthLabel, openChecks, waitsFor, type CloseCheck, type CloseRow, type HistoryItem } from './close-helpers'

const VIEWS = [['companies', 'Companies'], ['recurring', 'Recurring entries'], ['history', 'Closing times']] as const

export function ClosePage() {
  const [sp, setSp] = useSearchParams()
  const raw = sp.get('month') ?? ''
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : lastMonth()
  const view = sp.get('view') ?? 'companies'
  const company = sp.get('company')
  const go = (next: Record<string, string | null>) => setSp((prev) => {
    const out = new URLSearchParams(prev)
    for (const [k, v] of Object.entries(next)) if (v === null) out.delete(k); else out.set(k, v)
    return out
  })

  return (
    <div className="space-y-4">
      <PageHeader title="Month-end close" subtitle={`Goal: every company closed by day ${TARGET_DAYS} of the next month.`} />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <label htmlFor="close-month" className="block text-sm font-medium text-foreground">Month</label>
          <input id="close-month" type="month" value={month} onChange={(e) => { if (e.target.value) go({ month: e.target.value }) }}
            className="rounded-md border border-border bg-card px-3 py-2 text-sm" />
        </div>
        <nav aria-label="Close views" className="flex flex-wrap gap-2">
          {VIEWS.map(([k, label]) => (
            <Button key={k} variant={view === k && !company ? 'navy' : 'ghost'} aria-current={view === k && !company ? 'page' : undefined} onClick={() => go({ view: k, company: null })}>{label}</Button>
          ))}
        </nav>
      </div>
      {company ? <CompanyClose key={`${company}-${month}`} entityId={company} month={month} onBack={() => go({ company: null })} onOpen={(id) => go({ company: id })} />
        : view === 'recurring' ? <RecurringEntries key={month} month={month} />
          : view === 'history' ? <ClosingTimes month={month} />
            : <Companies month={month} onOpen={(id) => go({ company: id })} />}
    </div>
  )
}

type Board = { data: { month: string; can_sign: boolean; companies: CloseRow[]; unassigned: { id: string; name: string }[] } }

function CheckCell({ check, row }: { check: CloseCheck; row: CloseRow }) {
  if (check.status === 'not_applicable') return <span className="text-muted-foreground" title={check.detail}><span aria-hidden>–</span><span className="sr-only">{CHECK_LABEL.not_applicable}</span></span>
  const waiting = row.status === 'closed' ? null : waitsFor(check, row.checks)
  const badge = waiting ? <Badge tone="neutral">Wait</Badge> : <Badge tone={CHECK_TONE[check.status]}>{CHECK_LABEL[check.status]}</Badge>
  const about = waiting ? `Finish "${waiting.label}" first; this may clear by itself. ${check.detail}` : check.detail
  if (row.status === 'closed' || (check.status !== 'failed' && check.status !== 'needs_reason')) return <span title={check.detail}>{badge}</span>
  // A review can be a missing item or just need a reason, so it opens the company, where both are offered.
  const to = check.status === 'failed' ? fixLink(check, row.entity.id, row.month).to : `/books/close?month=${row.month.slice(0, 7)}&company=${row.entity.id}`
  return <Link to={to} title={about} aria-label={`${row.entity.name}, ${check.label}: ${about}`} className="underline-offset-2 hover:underline">{badge}</Link>
}

function Companies({ month, onOpen }: { month: string; onOpen: (id: string) => void }) {
  const board = useQuery({ queryKey: ['close', 'board', month], queryFn: () => api.get<Board>(`/close?month=${month}`) })
  const [adopting, setAdopting] = useState(false)
  const rows = board.data?.data.companies ?? []
  const active = rows.filter((r) => r.status !== 'not_started')
  const columns = active[0]?.checks ?? []
  const done = active.filter((r) => r.status === 'closed').length
  const onTime = active.filter((r) => r.status === 'closed' && (r.days_to_close ?? 99) <= TARGET_DAYS).length
  const loose = active.filter((r) => !r.adopted_from)
  const unassigned = board.data?.data.unassigned ?? []
  const adopt = useMutation({
    mutationFn: () => api.post<{ data: { changed: number } }>('/close/adopt', { entity_ids: loose.map((r) => r.entity.id), month }),
    onSuccess: (r) => { toast.success(`${r.data.changed} companies now lock only through a close`); setAdopting(false) },
    onError: (e: Error) => { setAdopting(false); toast.error(e.message) },
  })

  return (
    <QueryState query={board}>
      <div className="space-y-4">
        <p className="text-sm text-foreground">
          <strong>{done} of {active.length}</strong> companies closed for {monthLabel(month)}, {onTime} by day {TARGET_DAYS}.
          {board.isFetching && <span role="status" className="text-muted-foreground"> Checking again…</span>}
          {rows.length > active.length && ` ${rows.length - active.length} have no books for this month.`}
        </p>
        {unassigned.length > 0 && (
          <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="min-w-0 break-words text-sm text-foreground">{unassigned.map((p) => p.name).join(', ')} {unassigned.length === 1 ? 'has' : 'have'} tenant activity this month but {unassigned.length === 1 ? 'belongs' : 'belong'} to no company, so no check here can see it.</p>
            <Link to="/books/ar-posting" className="text-sm font-medium text-navy underline underline-offset-2">Assign in AR posting</Link>
          </Card>
        )}
        {board.data?.data.can_sign && loose.length > 0 && (
          <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="text-sm text-foreground">{loose.length} {loose.length === 1 ? 'company' : 'companies'} can still be locked without these checks.</p>
            <Button variant="ghost" onClick={() => setAdopting(true)}>Require the close from {monthLabel(month)}</Button>
          </Card>
        )}
        <Card className="hidden overflow-hidden p-0 md:block">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="sticky left-0 bg-card">Company</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Days to close</TableHead>
                {columns.map((k) => <TableHead key={k.key} className="min-w-24 whitespace-normal">{k.label}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {active.map((r) => (
                <TableRow key={r.entity.id}>
                  <TableCell className="sticky left-0 bg-card">
                    <button type="button" className="text-left font-medium text-foreground underline-offset-2 hover:underline" onClick={() => onOpen(r.entity.id)}>{r.entity.name}</button>
                  </TableCell>
                  <TableCell><Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge></TableCell>
                  <TableCell>{closedText(r) ? `${closedText(r)} (${formatDate(r.signed_at)})` : ''}</TableCell>
                  {r.checks.map((k) => <TableCell key={k.key}><CheckCell check={k} row={r} /></TableCell>)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
        <ul className="space-y-3 md:hidden">
          {active.map((r) => (
            <li key={r.entity.id}>
              <Card className="space-y-3 p-4">
                <div className="flex items-start justify-between gap-3">
                  <button type="button" className="text-left font-medium text-foreground underline underline-offset-2" onClick={() => onOpen(r.entity.id)}>{r.entity.name}</button>
                  <Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge>
                </div>
                {closedText(r) && <p className="text-sm text-muted-foreground">{closedText(r)} after month end</p>}
                {r.status !== 'closed' && openChecks(r).map((k) => (
                  <div key={k.key} className="flex items-start justify-between gap-3 text-sm">
                    <span className="min-w-0 break-words text-foreground">{k.label}: <span className="text-muted-foreground">{waitsFor(k, r.checks) ? `wait for "${waitsFor(k, r.checks)?.label}" first.` : k.detail}</span></span>
                    <CheckCell check={k} row={r} />
                  </div>
                ))}
              </Card>
            </li>
          ))}
        </ul>
        {active.length === 0 && <p className="text-sm text-muted-foreground">No company has books for this month. Import opening balances first.</p>}
      </div>
      <ConfirmDialog open={adopting} onOpenChange={setAdopting} title={`Require the close from ${monthLabel(month)}?`}
        description={`From then on, ${loose.length === 1 ? 'this company\'s' : `these ${loose.length} companies'`} months can be locked only by signing here, with every check passed. This cannot be undone.`}
        confirmLabel="Require the close" pending={adopt.isPending} onConfirm={() => adopt.mutate()} />
    </QueryState>
  )
}

function ClosingTimes({ month }: { month: string }) {
  const board = useQuery({ queryKey: ['close', 'board', month], queryFn: () => api.get<Board>(`/close?month=${month}`) })
  const history = useQuery({ queryKey: ['close', 'history', month], queryFn: () => api.get<{ data: { items: HistoryItem[] } }>(`/close/history?through=${month}&months=12`) })
  const items = history.data?.data.items ?? []
  const months = [...new Set(items.map((i) => i.month))].sort()
  const at = new Map(items.map((i) => [`${i.entity_id}:${i.month}`, i]))
  const companies = (board.data?.data.companies ?? []).filter((r) => r.status !== 'not_started')
  return (
    <QueryState query={[board, history]}>
      {months.length === 0 ? <p className="text-sm text-muted-foreground">No month is closed yet.</p> : (
        <Card className="overflow-hidden p-0">
          <Table>
            <TableHeader>
              <TableRow><TableHead className="sticky left-0 bg-card">Days after month end</TableHead>{months.map((m) => <TableHead key={m}>{m.slice(0, 7)}</TableHead>)}</TableRow>
            </TableHeader>
            <TableBody>
              {companies.map((r) => (
                <TableRow key={r.entity.id}>
                  <TableCell className="sticky left-0 max-w-40 truncate bg-card">{r.entity.name}</TableCell>
                  {months.map((m) => {
                    const i = at.get(`${r.entity.id}:${m}`)
                    return <TableCell key={m}>{i ? <Badge tone={i.how === 'locked' ? 'neutral' : i.days_to_close <= TARGET_DAYS ? 'active' : 'warning'}>{i.days_to_close}{i.how === 'locked' ? ' (no close)' : ''}</Badge> : <span className="text-muted-foreground">open</span>}</TableCell>
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </QueryState>
  )
}
