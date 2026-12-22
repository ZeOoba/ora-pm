// Books › Financials: statements from the native ledger, for one company or several. Every choice is
// in the URL, so a view can be linked. The server builds and checks the figures; this page shows them.
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router'
import { Download, Printer } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { DATE_PRESETS } from '../../lib/date-range'
import { PageHeader } from '../../components/PageHeader'
import { ViewToggle } from '../../components/ViewToggle'
import { QueryState } from '../../components/QueryState'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { EmptyState } from '../../components/ui/EmptyState'
import { DateInput, Select } from '../../components/form/inputs'
import type { GlAccount } from '../books/ChartOfAccounts'
import { AccountDetail } from './AccountDetail'
import { CompanyPicker } from './CompanyPicker'
import { StatementView } from './StatementView'
import { COMPARE_OPTIONS, REPORTS, REPORT_LABEL, isPointInTime, parseFilters, reportPath, type AccountLedger, type Company, type Statement } from './financials-helpers'

const AS_OF_PRESETS = [{ key: 'last_month', label: 'End of last month' }, { key: 'mtd', label: 'Today' }, { key: 'last_year', label: 'End of last year' }]

function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="flex w-full flex-col gap-1 sm:w-52"><span className="text-xs text-muted-foreground">{label}</span>{children}</label>
}

export function FinancialsPage() {
  const [sp, setSp] = useSearchParams()
  const [saving, setSaving] = useState(false)
  const f = parseFilters(sp)
  const update = (patch: Record<string, string>) => {
    const next = new URLSearchParams(sp)
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v)
      else next.delete(k)
    }
    setSp(next, { replace: true })
  }

  const companies = useQuery({ queryKey: ['gl-reports', 'entities'], queryFn: () => api.get<{ data: Company[] }>('/gl-reports/entities') })
  const all = companies.data?.data ?? []
  const withLedger = all.filter((c) => c.has_ledger).map((c) => c.id)
  const ids = f.companies.length ? f.companies : withLedger
  const isAccount = f.report === 'account'
  const accounts = useQuery({
    queryKey: ['gl', 'accounts', ids[0]], queryFn: () => api.get<{ data: GlAccount[] }>(`/gl/entities/${ids[0]}/accounts`), enabled: isAccount && ids.length === 1,
  })
  const path = companies.data ? reportPath(f, withLedger) : null
  const report = useQuery({ queryKey: ['gl-reports', 'report', path], queryFn: () => api.get<{ data: Statement | AccountLedger }>(path!), enabled: !!path })
  const data = path ? report.data?.data : undefined

  const save = async (format: 'csv' | 'xlsx') => {
    setSaving(true)
    try {
      const { blob, filename } = await api.download(`${path}&format=${format}`, `statement.${format}`)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const point = isPointInTime(f.report)
  const presets = point ? AS_OF_PRESETS : DATE_PRESETS
  const presetValue = f.preset === 'custom' || presets.some((p) => p.key === f.preset) ? f.preset : 'mtd'
  const setPreset = (key: string) => update(key === 'custom' ? { range: 'custom', from: f.from, to: f.to } : { range: key, from: '', to: '' })
  const setDates = (from: string, to: string) => update({ range: 'custom', from: from > to ? `${to.slice(0, 7)}-01` : from, to })
  const compare = COMPARE_OPTIONS[f.report]
  const comparing = (compare ?? []).some((o) => o.value === f.compare)
  const canCombine = !isAccount && f.report !== 'trial-balance' && f.report !== 'by-month' && ids.length > 1 && !comparing

  return (
    <div className="space-y-4">
      <PageHeader title="Financials" />
      <div className="overflow-x-auto pb-1 whitespace-nowrap print:hidden">
        <ViewToggle options={REPORTS} value={f.report} onChange={(report) => update({ report })} labels={REPORT_LABEL} />
      </div>
      <QueryState query={companies}>
        {!withLedger.length ? (
          <EmptyState title="No company has a ledger yet" message="Import a chart of accounts and an opening balance first." action={<Link to="/books/opening-balances" className="text-primary hover:underline">Opening balances</Link>} />
        ) : (
          <>
            <Card className="flex flex-wrap items-end gap-3 p-4 print:hidden">
              {isAccount ? (
                <>
                  <Labelled label="Company">
                    <Select value={ids.length === 1 ? ids[0] : ''} onChange={(e) => update({ companies: e.target.value, account: '' })}>
                      <option value="">Choose a company</option>
                      {all.filter((c) => c.has_ledger).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </Select>
                  </Labelled>
                  <Labelled label="Account">
                    <Select value={f.account} disabled={ids.length !== 1 || !accounts.data} onChange={(e) => update({ account: e.target.value, companies: ids[0] })}>
                      <option value="">Choose an account</option>
                      {(accounts.data?.data ?? []).map((a) => <option key={a.id} value={a.id}>{[a.number, a.qb_name].filter(Boolean).join(' ')}</option>)}
                    </Select>
                    {accounts.isError && <span className="text-xs text-status-danger">Could not load accounts</span>}
                  </Labelled>
                </>
              ) : (
                <div className="flex w-full flex-col gap-1 sm:w-60">
                  <span className="text-xs text-muted-foreground">Companies</span>
                  <CompanyPicker companies={all} selected={f.companies} onChange={(next) => update({ companies: next.join(',') })} />
                </div>
              )}
              <Labelled label={f.report === 'by-month' ? 'Twelve months ending' : point ? 'As of' : 'Period'}>
                <Select value={presetValue} onChange={(e) => setPreset(e.target.value)}>
                  {presets.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                  <option value="custom">{point ? 'Other date' : 'Other dates'}</option>
                </Select>
              </Labelled>
              {f.preset === 'custom' && (
                <div className="flex w-full gap-2 sm:w-auto">
                  {!point && <DateInput aria-label="From" value={f.from} max={f.to} onChange={(e) => e.target.value && setDates(e.target.value, f.to)} />}
                  <DateInput aria-label={point ? 'Date' : 'To'} value={f.to} onChange={(e) => e.target.value && setDates(f.from, e.target.value)} />
                </div>
              )}
              {compare && (
                <Labelled label="Compare with">
                  <Select value={comparing ? f.compare : ''} onChange={(e) => update({ compare: e.target.value })}>
                    <option value="">Nothing</option>
                    {compare.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </Select>
                </Labelled>
              )}
              {canCombine && (
                <Labelled label="Companies shown">
                  <Select value={f.combined ? 'total' : ''} onChange={(e) => update({ view: e.target.value })}>
                    <option value="">Side by side</option>
                    <option value="total">Combined only</option>
                  </Select>
                </Labelled>
              )}
              <div className="flex gap-1">
                <Button variant="ghost" className="px-2" disabled={!data?.ok || saving} onClick={() => void save('csv')}><Download className="mr-1 size-4" />CSV</Button>
                <Button variant="ghost" className="px-2" disabled={!data?.ok || saving} onClick={() => void save('xlsx')}><Download className="mr-1 size-4" />Excel</Button>
                <Button variant="ghost" className="px-2" disabled={!data?.ok} onClick={() => window.print()}><Printer className="mr-1 size-4" />Print</Button>
              </div>
            </Card>
            {!path ? (
              <EmptyState title={isAccount ? 'Choose a company and an account' : 'Choose a company'} message={isAccount ? 'You can also open an account from an amount on any statement.' : undefined} />
            ) : (
              <QueryState query={report}>
                {data && ('account' in data ? <AccountDetail key={path} l={data} /> : <StatementView s={data} />)}
              </QueryState>
            )}
          </>
        )}
      </QueryState>
    </div>
  )
}
