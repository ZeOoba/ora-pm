// One company's month: every check with its explanation, reasons for warnings, notes, the trial
// balance, and the sign-off that locks the month.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { QueryState } from '../../components/QueryState'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { CHECK_LABEL, CHECK_TONE, STATUS_LABEL, STATUS_TONE, closedText, dollars, fixLink, historyMonths, itemLines, monthLabel, nextReady, openChecks, waitsFor, type CloseCheck, type ClosePackage, type CloseRow, type TrialBalanceRow } from './close-helpers'

type BoardData = { data: { companies: CloseRow[] } }
const h = dataTableColumnHelper<TrialBalanceRow>()
const TB_COLUMNS = [
  h.accessor('number', { header: 'Number', enableSorting: true, cell: ({ row }) => <span className="font-mono">{row.original.number ?? ''}</span> }),
  h.accessor('qb_name', { header: 'Account', enableSorting: true }),
  h.accessor((r) => (r.net_cents > 0 ? r.net_cents / 100 : null), { id: 'debit', header: 'Debit', meta: { numeric: true }, cell: ({ row }) => (row.original.net_cents > 0 ? dollars(row.original.net_cents) : '') }),
  h.accessor((r) => (r.net_cents < 0 ? -r.net_cents / 100 : null), { id: 'credit', header: 'Credit', meta: { numeric: true }, cell: ({ row }) => (row.original.net_cents < 0 ? dollars(-row.original.net_cents) : '') }),
]
const sortKey = { failed: 0, needs_reason: 1, acknowledged: 2, passed: 3, not_applicable: 4 }

function CheckItem({ check, pkg, busy, onReason, onNormal, onLockEarlier }: { check: CloseCheck; pkg: ClosePackage; busy: boolean; onReason: (reason: string) => void; onNormal: (account_id: string, reason: string) => void; onLockEarlier: () => void }) {
  const [reason, setReason] = useState('')
  const editable = pkg.status !== 'closed' && pkg.status !== 'locked'
  const open = check.status === 'failed' || check.status === 'needs_reason'
  const link = fixLink(check, pkg.entity.id, pkg.month)
  const last = pkg.previous_reasons[check.key]
  const waiting = editable ? waitsFor(check, pkg.checks) : null
  const lines = itemLines(check.items)
  // An account that always runs on the other side is recorded once instead of explained every month.
  const accounts = check.key === 'account_signs' && editable && Array.isArray(check.items) ? (check.items as { account_id: string }[]).map((i) => i.account_id) : []
  return (
    <li className="space-y-2 border-b border-border py-3 last:border-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="font-medium text-foreground">{check.label}</p>
          <p className="break-words text-sm text-muted-foreground">{check.detail}</p>
        </div>
        <div className="flex items-center gap-3">
          {open && editable && !waiting && <Link className="text-sm font-medium text-navy underline underline-offset-2" to={link.to}>Open {link.label}</Link>}
          {waiting ? <Badge tone="neutral">Wait</Badge> : <Badge tone={CHECK_TONE[check.status]}>{CHECK_LABEL[check.status]}</Badge>}
        </div>
      </div>
      {open && lines.length > 0 && <ul className="list-disc space-y-0.5 pl-5 text-sm text-foreground">{lines.map((l, i) => (
        <li key={i} className="break-words">{l}
          {accounts[i] && reason.trim().length >= 3 && <button type="button" disabled={busy} className="ml-2 font-medium text-navy underline underline-offset-2" onClick={() => onNormal(accounts[i], reason.trim())}>Always normal for this account</button>}
        </li>
      ))}</ul>}
      {check.key === 'previous_locked' && editable && pkg.can_sign && historyMonths(pkg).length > 0 && (
        <Button type="button" variant="ghost" disabled={busy} onClick={onLockEarlier}>Lock the months before {monthLabel(pkg.adopted_from!)} without checks</Button>
      )}
      {check.acknowledged && <p className="text-sm text-foreground">Reason: {check.acknowledged.reason} <span className="text-muted-foreground">({check.acknowledged.by})</span></p>}
      {waiting && <p className="text-sm text-foreground">Finish &quot;{waiting.label}&quot; first. This may clear by itself; if it is still here after that, you can say why.</p>}
      {check.status === 'needs_reason' && editable && !waiting && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); onReason(reason) }}>
          <div className="min-w-0 flex-1 basis-56">
            <label htmlFor={`reason-${check.key}`} className="block text-sm text-foreground">If this is right, say why</label>
            <input id={`reason-${check.key}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm" />
          </div>
          {last && !reason && <Button type="button" variant="ghost" onClick={() => setReason(last)}>Use last month&apos;s reason</Button>}
          <Button type="submit" disabled={busy || reason.trim().length < 3}>Save reason</Button>
        </form>
      )}
    </li>
  )
}

export function CompanyClose({ entityId, month, onBack, onOpen }: { entityId: string; month: string; onBack: () => void; onOpen: (id: string) => void }) {
  const qc = useQueryClient()
  const path = `/close/${entityId}/${month}`
  const query = useQuery({ queryKey: ['close', 'package', entityId, month], queryFn: () => api.get<{ data: ClosePackage }>(path) })
  const boardKey = ['close', 'board', month]
  const next = nextReady(qc.getQueryData<BoardData>(boardKey)?.data.companies ?? [], entityId)
  const [note, setNote] = useState('')
  const [signing, setSigning] = useState(false)
  const [lockingEarlier, setLockingEarlier] = useState(false)
  // The shared query client loads the close again after every save and every refusal (lib/query-client.ts).
  const onError = (e: Error) => { setSigning(false); toast.error(e.message) }
  const acknowledge = useMutation({
    mutationFn: (v: { check: string; fingerprint: string; reason: string }) => api.post(`${path}/acknowledge`, v),
    onSuccess: () => { toast.success('Reason saved') }, onError,
  })
  const normal = useMutation({
    mutationFn: (v: { account_id: string; reason: string }) => api.post(`/close/${entityId}/contra-accounts`, v),
    onSuccess: () => { toast.success('Saved. This account will not be questioned again on this side.') }, onError,
  })
  const addNote = useMutation({
    mutationFn: () => api.post(`${path}/notes`, { note: note.trim() }),
    onSuccess: () => { setNote(''); toast.success('Note saved') }, onError,
  })
  const sign = useMutation({
    mutationFn: (hash: string) => api.post<{ data: { days_to_close: number } }>(`${path}/sign`, { state_hash: hash }),
    onSuccess: () => {
      setSigning(false); toast.success(`${monthLabel(month)} is closed`)
      // The board is not loaded again between companies; note this one so "Next" moves on.
      qc.setQueryData<BoardData>(boardKey, (b) => b && { data: { ...b.data, companies: b.data.companies.map((r) => (r.entity.id === entityId ? { ...r, status: 'closed' as const } : r)) } })
    }, onError,
  })
  // Oldest first, so a failure leaves no gap.
  const lockEarlier = useMutation({
    mutationFn: async (months: string[]) => { for (const m of months) await api.post('/gl/periods/lock', { entity_id: entityId, period_start: m }) },
    onSuccess: () => { setLockingEarlier(false); toast.success('Earlier months are locked') },
    onError: (e: Error) => { setLockingEarlier(false); onError(e) },
  })
  const pkg = query.data?.data
  const left = pkg ? openChecks(pkg).length : 0
  const checking = query.isFetching && !!pkg // what is shown was loaded earlier; the current results are on their way

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Button variant="ghost" onClick={onBack}>All companies</Button>
        {next && <Button variant={pkg?.status === 'closed' ? 'navy' : 'ghost'} onClick={() => onOpen(next.entity.id)}>Next ready: {next.entity.name}</Button>}
      </div>
      <QueryState query={query}>
        {pkg && (
          <>
            <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0">
                <h2 className="break-words text-lg font-semibold text-foreground">{pkg.entity.name}</h2>
                <p className="text-sm text-muted-foreground">{monthLabel(month)}, {pkg.entity.accounting_basis} basis</p>
              </div>
              <Badge tone={STATUS_TONE[pkg.status]}>{STATUS_LABEL[pkg.status]}</Badge>
              <div className="w-full text-sm text-foreground sm:w-auto">
                {pkg.status === 'closed' || pkg.status === 'locked'
                  ? <p>{pkg.status === 'closed' ? 'Signed' : 'Locked'} by {pkg.signed_by} on {formatDate(pkg.signed_at)}, {closedText(pkg)} after month end.</p>
                  : pkg.status === 'not_started' ? <p>This company&apos;s books do not cover this month.</p>
                    : pkg.status === 'open' ? <p>You can sign once the month is over.{left > 0 && ` ${left} to look at so far.`}</p>
                      : left > 0 ? <p>{left} {left === 1 ? 'item' : 'items'} left before this can be signed.</p>
                        : pkg.can_sign ? <Button disabled={checking} onClick={() => setSigning(true)}>Sign and lock {monthLabel(month)}</Button>
                          : <p>Ready. The approver can sign it now.</p>}
              </div>
            </Card>
            {pkg.checks.length > 0 && (
              <Card className="p-4">
                <h3 className="text-base font-semibold text-foreground">Checks{checking && <span role="status" className="ml-2 text-sm font-normal text-muted-foreground">Checking again…</span>}</h3>
                <ul>
                  {[...pkg.checks].sort((a, b) => sortKey[a.status] - sortKey[b.status]).map((k) => (
                    <CheckItem key={k.key + k.fingerprint} check={k} pkg={pkg} busy={checking || acknowledge.isPending || normal.isPending || lockEarlier.isPending} onLockEarlier={() => setLockingEarlier(true)} onNormal={(account_id, reason) => normal.mutate({ account_id, reason })} onReason={(reason) => acknowledge.mutate({ check: k.key, fingerprint: k.fingerprint, reason: reason.trim() })} />
                  ))}
                </ul>
              </Card>
            )}
            {pkg.status !== 'not_started' && (
              <Card className="space-y-3 p-4">
                <h3 className="text-base font-semibold text-foreground">Notes</h3>
                {pkg.notes.map((n, i) => <p key={i} className="break-words text-sm text-foreground">{n.note} <span className="text-muted-foreground">({n.by})</span></p>)}
                {pkg.notes.length === 0 && <p className="text-sm text-muted-foreground">No notes.</p>}
                {pkg.status !== 'closed' && pkg.status !== 'locked' && (
                  <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); addNote.mutate() }}>
                    <div className="min-w-0 flex-1 basis-56">
                      <label htmlFor="close-note" className="block text-sm text-foreground">Add a note to the close package</label>
                      <input id="close-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={4000} className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm" />
                    </div>
                    <Button type="submit" variant="ghost" disabled={!note.trim() || addNote.isPending}>Add note</Button>
                  </form>
                )}
              </Card>
            )}
            {pkg.trial_balance && (
              <Card className="space-y-3 p-4">
                <h3 className="text-base font-semibold text-foreground">Trial balance as of {formatDate(pkg.trial_balance.as_of)}</h3>
                <DataTable<TrialBalanceRow> mode="client" columns={TB_COLUMNS} queryKey={['close', 'tb', entityId, month]} rows={pkg.trial_balance.rows} getRowId={(r) => r.account_id} emptyTitle="No balances yet" csvFilename={`trial-balance-${month}`} />
              </Card>
            )}
            <ConfirmDialog open={lockingEarlier} onOpenChange={setLockingEarlier} title={`Lock the months before ${pkg.adopted_from ? monthLabel(pkg.adopted_from) : 'the first close'}?`}
              description={`This locks ${historyMonths(pkg).length} earlier ${historyMonths(pkg).length === 1 ? 'month' : 'months'} for good without running the checks. Do this only if those months were already closed in the old books.`}
              confirmLabel="Lock earlier months" pending={lockEarlier.isPending} onConfirm={() => lockEarlier.mutate(historyMonths(pkg))} />
            <ConfirmDialog open={signing} onOpenChange={setSigning} title={`Close ${monthLabel(month)} for ${pkg.entity.name}?`}
              description="This stores the checks and trial balance with your name and locks the month for good. The first close also locks the opening balance. Later corrections go in the next open month."
              confirmLabel="Sign and lock" pending={sign.isPending} onConfirm={() => { if (pkg.state_hash) sign.mutate(pkg.state_hash) }} />
          </>
        )}
      </QueryState>
    </div>
  )
}
