// Books › QuickBooks compare. One company and month at a time: import QuickBooks' trial balance,
// see the accounts that differ, and explain each difference with a document and a reason.
import { useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { PageHeader } from '../../components/PageHeader'
import { ViewToggle } from '../../components/ViewToggle'
import { useView } from '../../components/view-param'
import { Card } from '../../components/ui/Card'
import { AllCompanies } from './AllCompanies'
import { CompareMonth } from './CompareMonth'
import { PossibleErrors } from './PossibleErrors'
import { pickMonth } from './compare-helpers'

const VIEWS = ['month', 'all', 'errors'] as const

export function ComparePage() {
  const [sp, setSp] = useSearchParams()
  const [view, setView] = useView(VIEWS)
  const entityId = sp.get('entity') ?? ''
  const month = pickMonth(sp.get('month'))
  const entities = useQuery({ queryKey: ['gl', 'entities'], queryFn: () => api.get<{ data: { id: string; name: string }[] }>('/gl/entities') })
  const choose = (next: Record<string, string>) => {
    const p = new URLSearchParams(sp)
    for (const [k, v] of Object.entries(next)) { if (v) p.set(k, v); else p.delete(k) }
    setSp(p, { replace: true })
  }

  return (
    <div className="space-y-6">
      <PageHeader title="QuickBooks compare" subtitle="Compare a month with QuickBooks and explain every difference. Neither set of books is changed here." />
      <ViewToggle options={VIEWS} value={view} onChange={setView} labels={{ month: 'One company', all: 'All companies', errors: 'Possible errors' }} />
      {view === 'month' && (
        <>
          <Card className="flex flex-wrap gap-4 p-6">
            <div className="w-full max-w-md">
              <label className="block text-sm font-medium text-foreground" htmlFor="cmp-entity">Company</label>
              <select id="cmp-entity" value={entityId} onChange={(e) => choose({ entity: e.target.value })} className="w-full rounded-md border border-border px-3 py-2 text-sm">
                <option value="">Select a company…</option>
                {entities.data?.data.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-foreground" htmlFor="cmp-month">Month</label>
              <input id="cmp-month" type="month" value={month} onChange={(e) => choose({ month: e.target.value })} className="rounded-md border border-border px-3 py-2 text-sm" />
            </div>
          </Card>
          {entityId && <CompareMonth key={`${entityId}|${month}`} entityId={entityId} month={month} />}
        </>
      )}
      {view === 'all' && <AllCompanies month={month} onMonth={(m) => choose({ month: m })} onOpen={(entity, m) => choose({ entity, month: m, view: '' })} />}
      {view === 'errors' && <PossibleErrors month={month} />}
    </div>
  )
}
