import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { FileDropZone } from '../../components/ui/FileDropZone'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { decodeIif } from '../books/iif-file'
import { TB_MAX_BYTES, dollars, tbFileProblem } from '../books/opening-balance-helpers'
import { centsText, entriesLink, monthName, needsAttention, offText, type CarryPlan, type ImportPlan, type MonthData } from './compare-helpers'
import type { CompareRow } from '../../../server/lib/compare'

type ApiError = Error & { body?: { error?: unknown; data?: ImportPlan } }
const say = (e: ApiError) => toast.error(typeof e.body?.error === 'string' ? e.body.error : e.message)

const h = dataTableColumnHelper<CompareRow>()
const amount = (key: 'ledger_cents' | 'qb_cents' | 'difference_cents' | 'unexplained_cents', header: string) =>
  h.accessor(key, { header, enableSorting: true, cell: ({ row }) => <span className="font-mono">{row.original[key] ? dollars(row.original[key]) : ''}</span> })
const columns = (entityId: string, month: string) => [
  h.accessor('number', { header: 'Number', enableSorting: true, cell: ({ row }) => <span className="font-mono">{row.original.number ?? ''}</span> }),
  h.accessor('qb_name', { header: 'Account', enableSorting: true, cell: ({ row: { original: r } }) => (r.account_id
    ? <Link className="font-medium text-navy underline underline-offset-2" aria-label={`${r.qb_name}: entries for ${monthName(month)}`} to={entriesLink(entityId, r.account_id, month)}>{r.qb_name}</Link> : r.qb_name) }),
  amount('ledger_cents', 'Our books'),
  amount('qb_cents', 'QuickBooks'),
  amount('difference_cents', 'Difference'),
  amount('unexplained_cents', 'Left to explain'),
]

export function CompareMonth({ entityId, month }: { entityId: string; month: string }) {
  const qc = useQueryClient()
  const key = ['compare', entityId, month]
  const q = useQuery({ queryKey: key, queryFn: () => api.get<{ data: MonthData }>(`/compare/${entityId}?month=${month}-01`) })
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['compare'] }) }
  const table = useMemo(() => columns(entityId, month), [entityId, month])
  const [showAll, setShowAll] = useState(false)
  const [replacing, setReplacing] = useState(false)
  const [explaining, setExplaining] = useState<CompareRow[]>([])
  const [withdrawing, setWithdrawing] = useState<string | null>(null)
  const [carry, setCarry] = useState<CarryPlan | null>(null)

  const withdraw = useMutation({
    mutationFn: (id: string) => api.post(`/compare/explanations/${id}/withdraw`, {}),
    onSuccess: () => { toast.success('Explanation withdrawn'); setWithdrawing(null); refresh() }, onError: say,
  })
  const carryPreview = useMutation({
    mutationFn: () => api.post<{ data: CarryPlan }>(`/compare/${entityId}/carry-forward`, { month: `${month}-01` }),
    onSuccess: (r) => { if (r.data.explanations.length) setCarry(r.data); else toast.message('None of last month\'s explanations fit this month\'s differences') }, onError: say,
  })
  const carryApply = useMutation({
    mutationFn: () => api.post(`/compare/${entityId}/carry-forward`, { month: `${month}-01`, apply: true, expected_plan_hash: carry?.plan_hash }),
    onSuccess: () => { toast.success('Explanations repeated for this month'); setCarry(null); refresh() }, onError: say,
  })

  if (q.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>
  if (q.isError || !q.data) return <Card className="space-y-3 p-6"><p className="text-sm text-status-danger">{q.error?.message ?? 'The comparison could not be loaded'}</p><Button variant="ghost" onClick={() => void q.refetch()}>Try again</Button></Card>
  const d = q.data.data
  const name = new Map(d.rows.map((r) => [r.account_id, r.qb_name]))

  if (!d.trial_balance || replacing) {
    return <ImportTrialBalance entityId={entityId} month={month} onCancel={replacing ? () => setReplacing(false) : undefined} onDone={() => { setReplacing(false); refresh() }} />
  }
  const rows = d.rows.filter((r) => showAll || needsAttention(r))
  const differs = d.rows.some((r) => r.difference_cents !== 0)
  return (
    <>
      <Card className="flex flex-wrap items-center justify-between gap-3 p-6">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{d.entity.name}, {monthName(month)}</h2>
            <Badge tone={d.tied ? 'active' : 'warning'}>{!d.tied ? 'Not tied' : differs ? 'Differences explained' : 'Tied to QuickBooks'}</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            {d.tied ? (differs ? 'The books differ, and every difference is explained.' : 'Every account agrees to the cent.') : offText(d.rows)} From {d.trial_balance.file_name}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {!d.tied && <Button variant="ghost" disabled={carryPreview.isPending} onClick={() => carryPreview.mutate()}>Repeat last month's explanations</Button>}
          <Button variant="ghost" onClick={() => setReplacing(true)}>Import a corrected file</Button>
        </div>
      </Card>

      <Card className="space-y-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">Debit balances are positive, credit balances negative. Choose an account to see its entries for the month. Tick the accounts one document explains.</p>
          <label className="flex items-center gap-2 text-sm text-foreground"><input type="checkbox" className="size-4 accent-navy" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />Show accounts that agree</label>
        </div>
        <DataTable<CompareRow> mode="client" columns={table} queryKey={[...key, showAll]} rows={rows} getRowId={(r) => r.account_id ?? 'prior-years'} emptyTitle="No differences"
          emptyMessage="Every account agrees with QuickBooks." csvFilename={`compare-${month}`}
          bulkActions={(selected, clear) => {
            const open = selected.filter((r) => r.account_id && r.unexplained_cents)
            return <Button disabled={!open.length} onClick={() => { setExplaining(open); clear() }}>Explain {open.length} account{open.length === 1 ? '' : 's'}</Button>
          }} />
      </Card>

      {explaining.length > 0 && <ExplainForm key={explaining.map((r) => r.account_id).join()} entityId={entityId} month={month} rows={explaining} onClose={() => setExplaining([])} onSaved={() => { setExplaining([]); refresh() }} />}

      {d.explanations.length > 0 && (
        <Card className="space-y-3 p-6">
          <h2 className="text-base font-semibold text-foreground">Explanations</h2>
          <ul className="divide-y divide-border">
            {d.explanations.map((x) => (
              <li key={x.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="text-foreground">{name.get(x.account_id) ?? 'Account'} <span className="font-mono">{dollars(x.amount_cents)}</span></p>
                  <p className="break-words text-muted-foreground">{x.reason} ({x.document_name}{x.document_page ? `, page ${x.document_page}` : ''}; {x.created_by})</p>
                </div>
                <Button variant="ghost" onClick={() => setWithdrawing(x.id)}>Withdraw</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <ConfirmDialog open={withdrawing !== null} onOpenChange={(o) => { if (!o) setWithdrawing(null) }} title="Withdraw this explanation?" description="Its amount goes back to unexplained. The record is kept." confirmLabel="Withdraw" pending={withdraw.isPending} onConfirm={() => { if (withdrawing) withdraw.mutate(withdrawing) }} />
      <ConfirmDialog open={carry !== null} onOpenChange={(o) => { if (!o) setCarry(null) }} title={`Repeat ${carry?.explanations.length ?? 0} explanation${carry?.explanations.length === 1 ? '' : 's'}?`}
        description={carry?.explanations.map((x) => `${name.get(x.account_id) ?? 'Account'} ${dollars(x.amount_cents)}: ${x.reason}`).join('. ')} confirmLabel="Repeat them" pending={carryApply.isPending} onConfirm={() => carryApply.mutate()} />
    </>
  )
}

function ExplainForm({ entityId, month, rows, onClose, onSaved }: { entityId: string; month: string; rows: CompareRow[]; onClose: () => void; onSaved: () => void }) {
  const [doc, setDoc] = useState('')
  const [page, setPage] = useState('')
  const [reason, setReason] = useState('')
  const [amounts, setAmounts] = useState<Record<string, string>>(() => Object.fromEntries(rows.map((r) => [r.account_id!, centsText(r.unexplained_cents)])))
  const save = useMutation({
    mutationFn: () => api.post(`/compare/${entityId}/explanations`, {
      month: `${month}-01`, document_name: doc, document_page: page ? Number(page) : null, reason, lines: rows.map((r) => ({ account_id: r.account_id, amount: amounts[r.account_id!] })),
    }),
    onSuccess: () => { toast.success('Explanation saved'); onSaved() }, onError: say,
  })
  const field = 'w-full rounded-md border border-border px-3 py-2 text-sm'
  return (
    <Card className="space-y-4 p-6">
      <h2 className="text-base font-semibold text-foreground">Explain the difference</h2>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
        {rows.map((r) => (
          <div key={r.account_id} className="flex flex-wrap items-center gap-3">
            <label className="min-w-0 flex-1 text-sm text-foreground" htmlFor={`amt-${r.account_id}`}>{r.qb_name}</label>
            <input id={`amt-${r.account_id}`} inputMode="decimal" className="w-36 rounded-md border border-border px-3 py-2 text-right font-mono text-sm" value={amounts[r.account_id!]} onChange={(e) => setAmounts({ ...amounts, [r.account_id!]: e.target.value })} />
          </div>
        ))}
        <div className="grid gap-4 sm:grid-cols-[1fr_7rem]">
          <div><label className="block text-sm font-medium text-foreground" htmlFor="x-doc">Document</label><input id="x-doc" required minLength={3} maxLength={300} className={field} placeholder="January bank statement.pdf" value={doc} onChange={(e) => setDoc(e.target.value)} /></div>
          <div><label className="block text-sm font-medium text-foreground" htmlFor="x-page">Page</label><input id="x-page" type="number" min={1} className={field} value={page} onChange={(e) => setPage(e.target.value)} /></div>
        </div>
        <div><label className="block text-sm font-medium text-foreground" htmlFor="x-reason">Why the books differ</label><textarea id="x-reason" required minLength={10} maxLength={2000} rows={3} className={field} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
        <div className="flex flex-wrap gap-2"><Button type="submit" disabled={save.isPending}>Save explanation</Button><Button type="button" variant="ghost" onClick={onClose}>Cancel</Button></div>
      </form>
    </Card>
  )
}

function ImportTrialBalance({ entityId, month, onDone, onCancel }: { entityId: string; month: string; onDone: () => void; onCancel?: () => void }) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null)
  const [plan, setPlan] = useState<ImportPlan | null>(null)
  const run = useMutation({
    mutationFn: (v: { file: { name: string; text: string }; hash?: string }) => api.post<{ data: ImportPlan }>(`/compare/${entityId}/trial-balance`,
      { month: `${month}-01`, csv: v.file.text, file_name: v.file.name, ...(v.hash ? { apply: true, expected_plan_hash: v.hash } : {}) }),
    onSuccess: (r) => { if (r.data.applied) { toast.success(`QuickBooks trial balance imported for ${monthName(month)}`); onDone() } else setPlan(r.data) },
    onError: (e: ApiError) => { setPlan(e.body?.data ?? null); say(e) },
  })
  const onFile = async (f: File) => {
    const problem = tbFileProblem(f)
    if (problem) { toast.error(problem); return }
    const next = { name: f.name, text: decodeIif(await f.arrayBuffer()) }
    setFile(next); setPlan(null); run.mutate({ file: next })
  }
  const ready = !!plan && !!file && plan.errors.length === 0
  return (
    <Card className="space-y-4 p-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">Import QuickBooks for {monthName(month)}</h2>
        <p className="text-sm text-muted-foreground">
          In this company's QuickBooks file: Reports → Accountant &amp; Taxes → Trial Balance, as of the last day of the month. Export to Excel, name the columns Account, Debit and Credit, keep the title rows and the TOTAL row, and save as CSV.
        </p>
      </div>
      <FileDropZone onFile={(f) => void onFile(f)} accept={[]} maxBytes={TB_MAX_BYTES} hint="Drop the trial balance .csv here, or click to browse" />
      {file && <p className="break-words text-sm text-foreground">{file.name}{ready ? `: ${plan.lines.length} accounts, ${dollars(plan.debit_cents)} on each side` : ''}</p>}
      {plan && plan.errors.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-status-danger" aria-label="Problems">{plan.errors.map((m) => <li key={m}>{m}</li>)}</ul>}
      {plan && plan.warnings.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground" aria-label="Warnings">{plan.warnings.map((m) => <li key={m}>{m}</li>)}</ul>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={!ready || run.isPending} onClick={() => { if (file && plan) run.mutate({ file, hash: plan.plan_hash }) }}>Import and compare</Button>
        {onCancel && <Button variant="ghost" onClick={onCancel}>Cancel</Button>}
      </div>
    </Card>
  )
}
