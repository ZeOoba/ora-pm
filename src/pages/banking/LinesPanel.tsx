// Every bank line of a month and what it is matched to; undo a match here.
import { useQuery, useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Badge } from '../../components/ui/Badge'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { ReasonButton } from './ReasonDialog'
import { dollars, errorText, type BankLine } from './banking-helpers'

type Line = BankLine & { match_id: string | null; match_kind: string | null; match_reason: string | null; matched_to: string | null }
const h = dataTableColumnHelper<Line>()

export function LinesPanel({ accountId, month, onMonth, onChanged }: { accountId: string; month: string; onMonth: (m: string) => void; onChanged: () => void }) {
  const q = useQuery({ queryKey: ['banking', 'lines', accountId, month], queryFn: () => api.get<{ data: Line[] }>(`/banking/accounts/${accountId}/lines?month=${month}`), enabled: /^\d{4}-\d{2}$/.test(month) })
  const undo = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => api.post(`/banking/matches/${id}/undo`, { reason }),
    onSuccess: () => { toast.success('Match undone'); onChanged() },
    onError: (e) => toast.error(errorText(e)),
  })
  const columns = [
    h.accessor('posted_date', { header: 'Date', enableSorting: true, cell: (c) => formatDate(c.getValue()) }),
    h.accessor('description', { header: 'Bank description', enableSorting: true }),
    h.accessor('amount_cents', { header: 'Amount', enableSorting: true, meta: { numeric: true, csv: (r: Line) => (r.amount_cents / 100).toFixed(2) }, cell: (c) => dollars(c.getValue()) }),
    h.accessor((r) => (r.match_id ? r.matched_to ?? 'Matched' : 'Not matched'), { id: 'matched', header: 'Matched to',
      cell: ({ row }) => (row.original.match_id ? <span title={row.original.match_reason ?? undefined}>{row.original.matched_to}</span> : <Badge tone="warning">Not matched</Badge>) }),
    h.display({ id: 'undo', header: '', cell: ({ row }) => {
      const l = row.original
      return l.match_id && (
        <ReasonButton label="Undo" title="Undo this match?" confirmLabel="Undo match" destructive pending={undo.isPending} onConfirm={(reason) => undo.mutate({ id: l.match_id as string, reason })}
          description={l.match_kind === 'ledger' ? 'The ledger entries stay as they are. Why is it being undone?' : 'The entry this match posted is reversed in the ledger too. Why is it being undone?'} />
      )
    } }),
  ]
  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm text-foreground">Month<input type="month" value={month} onChange={(e) => onMonth(e.target.value)} className="rounded-md border border-border px-3 py-2 text-sm" /></label>
      <DataTable<Line> mode="client" columns={columns} queryKey={['banking', 'lines-table', accountId, month]} rows={q.data?.data} error={q.error} onRetry={() => void q.refetch()} getRowId={(r) => r.id}
        clientSearchFn={(r, t) => `${r.description} ${r.matched_to ?? ''} ${dollars(r.amount_cents)}`.toLowerCase().includes(t.toLowerCase())} searchPlaceholder="Search lines" csvFilename={`ora-bank-lines-${month}`} emptyTitle="No bank lines in this month" />
    </div>
  )
}
