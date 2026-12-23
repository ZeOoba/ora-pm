// Books › Bank matching. One bank account at a time: import the statement, match its lines, finish the
// reconciliation. ?entity=<id>&month=YYYY-MM (from the month-end close) chooses the company and month.
import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { PageHeader } from '../../components/PageHeader'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { QueryState } from '../../components/QueryState'
import { Field } from '../../components/form/Field'
import { Select } from '../../components/form/inputs'
import { AccountSetup, AddAccount } from './AccountSetup'
import { ImportStatement } from './ImportStatement'
import { LinesPanel } from './LinesPanel'
import { MatchList } from './MatchList'
import { ReconcilePanel } from './ReconcilePanel'
import { monthEnd, startMonth, type BankAccount, type LedgerAccount } from './banking-helpers'

type Entity = { id: string; name: string; ledger_start_date: string | null }

export function BankingPage() {
  const qc = useQueryClient()
  const [sp, setSp] = useSearchParams()
  const entityId = sp.get('entity') ?? ''
  const [month, setMonth] = useState(() => startMonth(sp.get('month'), new Date()))
  const [date, setDate] = useState(() => monthEnd(month))
  const [adding, setAdding] = useState(false)
  const entities = useQuery({ queryKey: ['gl', 'entities'], queryFn: () => api.get<{ data: Entity[] }>('/gl/entities') })
  const accounts = useQuery({ queryKey: ['banking', 'accounts', entityId], queryFn: () => api.get<{ data: BankAccount[] }>(`/banking/accounts?entity_id=${entityId}`), enabled: !!entityId })
  const chart = useQuery({ queryKey: ['gl', 'accounts', entityId], queryFn: () => api.get<{ data: LedgerAccount[] }>(`/gl/entities/${entityId}/accounts`), enabled: !!entityId })

  const list = accounts.data?.data ?? []
  const account = list.find((a) => a.id === sp.get('account')) ?? list.find((a) => a.is_active) ?? list[0]
  const entity = entities.data?.data.find((e) => e.id === entityId)
  const usable = (chart.data?.data ?? []).filter((a) => a.is_active)
  const choose = (over: { entity?: string; account?: string }) => {
    setAdding(false)
    setSp({ entity: over.entity ?? entityId, month, ...(over.account ? { account: over.account } : {}) }, { replace: true })
  }
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['banking'] }) }

  return (
    <div className="space-y-4">
      <PageHeader title="Bank matching" subtitle="Import the statement, match every line, finish the reconciliation" />
      <Card className="grid gap-x-4 p-4 sm:grid-cols-2 sm:p-6">
        <Field label="Company" htmlFor="bank-entity">
          <Select id="bank-entity" value={entityId} onChange={(e) => choose({ entity: e.target.value })}>
            <option value="">Choose a company…</option>
            {entities.data?.data.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </Select>
        </Field>
        {account && (
          <Field label="Bank account" htmlFor="bank-account">
            <div className="flex gap-2">
              <Select id="bank-account" value={account.id} onChange={(e) => choose({ account: e.target.value })}>
                {list.map((a) => <option key={a.id} value={a.id}>{a.name} (ends {a.last4}){a.is_active ? '' : ', closed'}</option>)}
              </Select>
              <Button variant="ghost" className="shrink-0" onClick={() => setAdding(true)}>Add</Button>
            </div>
          </Field>
        )}
      </Card>
      {entityId && (
        <QueryState query={[entities, accounts, chart]}>
          {entity && !entity.ledger_start_date && !account ? <Card className="p-6 text-sm text-foreground">Set this company's ledger start date under Opening balances first.</Card>
            : adding || !account ? <AddAccount key={entityId} entityId={entityId} accounts={usable} startDate={entity?.ledger_start_date ?? null} onAdded={(id) => { choose({ account: id }); refresh() }} onCancel={account ? () => setAdding(false) : undefined} />
              : (
                <Tabs key={account.id} defaultValue="match" className="gap-4">
                  <TabsList className="w-full sm:w-fit">
                    <TabsTrigger value="match">Match</TabsTrigger><TabsTrigger value="reconcile">Reconcile</TabsTrigger><TabsTrigger value="lines">Lines</TabsTrigger><TabsTrigger value="setup">Setup</TabsTrigger>
                  </TabsList>
                  <TabsContent value="match" className="space-y-4">
                    <ImportStatement accountId={account.id} onImported={refresh} />
                    <MatchList accountId={account.id} month={month} accounts={usable.filter((a) => a.id !== account.account_id)} onChanged={refresh} />
                  </TabsContent>
                  <TabsContent value="reconcile"><ReconcilePanel accountId={account.id} date={date} onDate={setDate} onChanged={refresh} /></TabsContent>
                  <TabsContent value="lines"><LinesPanel accountId={account.id} month={month} onMonth={setMonth} onChanged={refresh} /></TabsContent>
                  <TabsContent value="setup"><AccountSetup accountId={account.id} onChanged={refresh} /></TabsContent>
                </Tabs>
              )}
        </QueryState>
      )}
    </div>
  )
}
