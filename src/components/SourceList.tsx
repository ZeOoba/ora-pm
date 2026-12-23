import { useQuery } from '@tanstack/react-query'
import { api } from '../lib/api'
import { SectionCard } from './EntityPage'
import { formatDate } from '../lib/format'

type Item = {
  id: string; action: 'added' | 'changed'; changes: Record<string, unknown>; details: Record<string, unknown>; source_file: string | null; source_row: number | null
  source_name: string | null; source_place: string | null; quote: string | null; confidence: string | null; company_loads: { loaded_by: string; loaded_at: string } | null
}
const detail = (d: Record<string, unknown>) => Object.entries(d).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${k.replace(/_/g, ' ')}: ${String(v)}`).join('; ')

/** The papers behind values that came in through Load company data. Shows nothing for a record that was typed in. */
export function SourceList({ table, id }: { table: string; id: string }) {
  const q = useQuery({ queryKey: ['company-data-sources', table, id], queryFn: () => api.get<{ data: Item[] }>(`/company-data/sources/${table}/${id}`).then((r) => r.data) })
  if (!q.data?.length) return null
  return (
    <SectionCard title="Where these figures came from">
      <ul className="space-y-3 text-sm">
        {q.data.map((s) => (
          <li key={s.id} className="break-words">
            <p className="text-foreground">{[s.source_name, s.source_place].filter(Boolean).join(', ') || 'No paper named'}{s.confidence ? ` (${s.confidence} confidence)` : ''}</p>
            {s.quote && <q className="text-muted-foreground">{s.quote}</q>}
            {detail(s.details) && <p className="text-muted-foreground">Also in the papers: {detail(s.details)}</p>}
            <p className="text-xs text-muted-foreground">{s.action === 'added' ? 'Added' : `Changed ${Object.keys(s.changes).map((k) => k.replace(/_/g, ' ')).join(', ')}`}{s.company_loads ? ` ${formatDate(s.company_loads.loaded_at)} by ${s.company_loads.loaded_by}` : ''} from {s.source_file}, row {s.source_row}</p>
          </li>
        ))}
      </ul>
    </SectionCard>
  )
}
