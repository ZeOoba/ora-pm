import { useEffect } from 'react'
import { Link } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { Badge } from '../../components/ui/Badge'
import type { Tone } from '../../components/ui/badge-tone'
import { DataTable, type FilterDef } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { csvFilename } from '../../components/data-table/csv'
import { ACTION, actorName, describeChanges, KIND, recordHref, whenText, type RecordChange } from './history-view'

const TONE: Record<RecordChange['action'], Tone> = { insert: 'active', update: 'neutral', delete: 'danger' }
const h = dataTableColumnHelper<RecordChange>()
const link = 'text-navy underline-offset-2 hover:underline'

const when = h.accessor('changed_at', { header: 'When', meta: { csv: (r: RecordChange) => r.changed_at }, cell: ({ row }) => <span className="whitespace-nowrap">{whenText(row.original.changed_at)}</span> })
const who = h.accessor((r) => actorName(r), { id: 'actor', header: 'Who' })
// On a record's own page the table shares the width with a side panel, so the name goes under the time.
const whenAndWho = h.accessor((r) => `${r.changed_at} ${actorName(r)}`, { id: 'when', header: 'When and who', cell: ({ row: { original: r } }) => (
  <span className="block whitespace-nowrap">{whenText(r.changed_at)}<span className="block text-muted-foreground">{actorName(r)}</span></span>
) })
const what = h.accessor((r) => `${KIND[r.table_name] ?? r.table_name} ${ACTION[r.action].toLowerCase()}`, { id: 'action', header: 'Change', cell: ({ row: { original: r } }) => (
  <span className="flex flex-col items-start gap-1">{KIND[r.table_name] ?? r.table_name}<Badge tone={TONE[r.action]}>{ACTION[r.action]}</Badge></span>
) })
const record = h.accessor('label', { header: 'Record', cell: ({ row }) => {
  const href = recordHref(row.original)
  return <span className="block min-w-36 whitespace-normal">{href ? <Link to={href} className={link}>{row.original.label}</Link> : row.original.label}</span>
} })
const details = h.accessor((r) => describeChanges(r).join('; '), { id: 'changes', header: 'Details', cell: ({ row }) => (
  <ul className="min-w-64 max-w-xl whitespace-normal break-words">{describeChanges(row.original).map((line) => <li key={line}>{line}</li>)}</ul>
) })

const FILTERS: FilterDef[] = [
  { id: 'table', label: 'Records', options: Object.entries(KIND).map(([value, label]) => ({ value, label })) },
  { id: 'action', label: 'Changes', options: Object.entries(ACTION).map(([value, label]) => ({ value, label })) },
]

/** One record's changes (with its units, or its rent steps and recurring charges), or everything when no id is given. */
export function HistoryTable({ recordId }: { recordId?: string }) {
  const qc = useQueryClient()
  // Any page may have saved something since this was last read.
  useEffect(() => { void qc.invalidateQueries({ queryKey: ['history'] }) }, [qc])
  return (
    <DataTable<RecordChange>
      columns={recordId ? [whenAndWho, what, details] : [when, who, what, record, details]}
      queryKey={['history', recordId ?? 'all']} fetchPage={(p) => api.list<RecordChange>('/history', { ...p, record_id: recordId })}
      searchable={false} filters={recordId ? undefined : FILTERS} csvFilename={csvFilename('change-history')}
      emptyTitle="No changes recorded" emptyMessage="Changes are recorded from the day this was switched on." />
  )
}
