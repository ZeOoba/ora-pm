// Load company data: drop the files, see each record beside what the app has, answer what only a person can, load.
// The server decides everything shown here; this page keeps the answers and asks again after each one.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { PageHeader } from '../../components/PageHeader'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { FileDropZone } from '../../components/ui/FileDropZone'
import { Select, TextInput } from '../../components/form/inputs'
import type { Decision, Decisions } from '../../../server/lib/company-data/groups'
import type { RecordKind } from '../../../server/lib/company-data/plan'
import { blanksIn, change, fillBlanks, inView, KIND_LABELS, MAX_LOAD_BYTES, monthName, needsAnswer, readDropped, usd, VIEWS, type LoadFile, type Preview, type ViewKey } from './company-data-helpers'
import { OpenQuestions } from '../../components/OpenQuestions'
import { RecordCard } from './RecordCard'

const PAGE = 25
type Failed = Error & { body?: { error?: unknown; data?: Preview } }
const words = (e: Failed) => (typeof e.body?.error === 'string' ? e.body.error : e.message)

function Lines({ title, lines, tone = 'text-foreground' }: { title: string; lines: string[]; tone?: string }) {
  if (!lines.length) return null
  return (
    <details className="text-sm" open={lines.length <= 5}>
      <summary className={`cursor-pointer font-medium ${tone}`}>{title} ({lines.length})</summary>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">{lines.map((l, i) => <li key={i} className="break-words">{l}</li>)}</ul>
    </details>
  )
}

export function CompanyDataPage() {
  const qc = useQueryClient()
  const [files, setFiles] = useState<LoadFile[]>([])
  const [decisions, setDecisions] = useState<Decisions>({})
  const [plan, setPlan] = useState<Preview | null>(null)
  const [view, setView] = useState<ViewKey>('answer')
  const [kind, setKind] = useState<RecordKind | ''>('')
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(PAGE)
  const [confirming, setConfirming] = useState(false)
  // Counts the answers given; the plan on screen is current only when it was made from the last one.
  const [asked, setAsked] = useState(0)
  const [answered, setAnswered] = useState(-1)
  const latest = useRef(0)

  const preview = useMutation({
    mutationFn: (v: { files: LoadFile[]; decisions: Decisions; n: number; first: boolean }) => api.post<{ data: Preview }>('/company-data/preview', { files: v.files, decisions: v.decisions }),
    onSuccess: (res, v) => {
      if (v.n !== latest.current) return
      setPlan(res.data)
      setAnswered(v.n)
      if (v.first) setView(res.data.records.some(needsAnswer) ? 'answer' : res.data.counts.different ? 'different' : 'new')
    },
    onError: (e: Failed, v) => { if (v.n === latest.current) toast.error(words(e)) },
  })
  const { mutate } = preview
  const stale = asked !== answered

  useEffect(() => {
    if (!files.length) return
    latest.current = asked
    const first = answered < 0
    const t = setTimeout(() => mutate({ files, decisions, n: asked, first }), first ? 0 : 500)
    return () => clearTimeout(t)
    // `asked` moves with every change of files or answers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked])

  const load = useMutation({
    mutationFn: () => api.post<{ data: Preview }>('/company-data/load', { files, decisions, plan_hash: plan?.plan_hash }),
    onSuccess: async (res) => {
      setConfirming(false)
      const n = res.data.loaded
      toast.success(n ? `Loaded: ${n.added.toLocaleString('en-US')} added, ${n.changed.toLocaleString('en-US')} changed` : 'There was nothing to load')
      await qc.invalidateQueries()
      setAsked((x) => x + 1)
    },
    onError: (e: Failed) => { setConfirming(false); toast.error(words(e)); setAsked((x) => x + 1) },
  })

  const onFiles = async (dropped: File[]) => {
    try {
      const read = await readDropped(dropped)
      setFiles(read); setDecisions({}); setPlan(null); setAnswered(-1); setLimit(PAGE); setAsked((x) => x + 1)
    } catch (e) { toast.error((e as Error).message) }
  }
  const answer = (key: string, over: Decision) => { setDecisions((d) => change(d, key, over)); setAsked((x) => x + 1) }

  const records = useMemo(() => plan?.records ?? [], [plan])
  const q = search.trim().toLowerCase()
  const ofKind = useMemo(() => records.filter((r) => (!kind || r.kind === kind) && (!q || `${r.title} ${r.where}`.toLowerCase().includes(q))), [records, kind, q])
  const shown = ofKind.filter((r) => inView(r, view))
  const blanks = blanksIn(ofKind)
  const noBasis = records.filter((r) => r.needs_basis)
  const reset = () => setLimit(PAGE)
  const moves = plan ? plan.totals.changed : 0

  return (
    <div className="space-y-6 pb-32">
      <PageHeader title="Load company data" subtitle="Adds what the app is missing. It never deletes, bills, posts to the books or contacts a tenant." />
      <Card className="space-y-3 p-4 sm:p-6">
        <FileDropZone onFiles={(f) => void onFiles(f)} accept={[]} maxBytes={MAX_LOAD_BYTES} hint={files.length ? 'Drop other files to start over' : 'Drop one zip or the CSV files here, or click to choose them'} />
        {files.length > 0 && <p className="break-words text-sm text-muted-foreground">{files.length} {files.length === 1 ? 'file' : 'files'} read. Nothing is saved until you load. You can load what is ready and drop the same files again later.</p>}
        {!plan && preview.isPending && <p role="status" className="text-sm text-foreground">Comparing with the app…</p>}
        {!plan && preview.isError && <Button onClick={() => setAsked((x) => x + 1)}>Try again</Button>}
      </Card>

      {!plan && <OpenQuestions />}

      {plan && (
        <>
          <Card className="space-y-4 p-4 sm:p-6">
            {plan.blocking.length > 0 && (
              <div role="alert" className="rounded-md border border-status-danger/30 bg-status-danger/5 p-3 text-sm text-status-danger">
                <p className="font-medium">These files cannot load yet</p>
                <ul className="mt-1 list-disc pl-5">{plan.blocking.map((b) => <li key={b}>{b}</li>)}</ul>
              </div>
            )}
            <div>
              <p className="text-xs uppercase tracking-wider text-muted-foreground">All {monthName(plan.next_bill_month)} bills together</p>
              <p className="font-display text-2xl text-foreground sm:text-3xl">{plan.totals.before === plan.totals.after ? <>Stay {usd(plan.totals.after)}</> : <>{usd(plan.totals.before)} to {usd(plan.totals.after)}</>}</p>
              <p className="text-sm text-muted-foreground">{moves === 0 ? 'No tenant’s bill changes.' : `${moves} ${moves === 1 ? 'lease changes' : 'leases change'}. Each one says how. Months before ${monthName(plan.next_bill_month)} are not billed by this.`}</p>
            </div>
            {plan.other_effects.length > 0 && <Lines title="Leases outside the files whose bill would change" tone="text-status-danger" lines={plan.other_effects.map((o) => `${o.label}: ${usd(o.before)} to ${usd(o.after)}`)} />}
            <Lines title="Rows left out" tone="text-status-danger" lines={plan.refused.map((r) => `${r.file} row ${r.row}: ${r.problem}`)} />
            <Lines title="Papers that disagree, matched to no record" lines={plan.loose_conflicts.map((c) => c.text)} />
            <Lines title="In the app and not matched by these files (left as they are)" lines={plan.not_in_files.map((n) => `${KIND_LABELS[n.kind][0]}: ${n.label}`)} />
            <Lines title="Notes about the files" lines={plan.notes} />
          </Card>

          {noBasis.length > 0 && (
            <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
              <p className="min-w-0 text-sm text-foreground">No paper says how {noBasis.length} new {noBasis.length === 1 ? 'company keeps its' : 'companies keep their'} books. Set {noBasis.length === 1 ? 'it' : 'them all'} here, or one by one below.</p>
              <Select aria-label="Books of every company with no basis" className="sm:w-56" value={decisions['company:*']?.basis ?? ''} onChange={(e) => { const v = e.target.value as 'accrual' | 'cash' | ''; setDecisions((d) => ({ ...d, 'company:*': v ? { basis: v } : {} })); setAsked((x) => x + 1) }}>
                <option value="">Not chosen</option><option value="accrual">All accrual</option><option value="cash">All cash</option>
              </Select>
            </Card>
          )}

          <div className="space-y-3">
            <div className="flex gap-2 overflow-x-auto pb-1" role="group" aria-label="Show">
              {VIEWS.map(([k, label]) => (
                <Button key={k} variant={view === k ? 'navy' : 'ghost'} aria-pressed={view === k} className="shrink-0" onClick={() => { setView(k); reset() }}>{label} ({ofKind.filter((r) => inView(r, k)).length})</Button>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-[14rem_minmax(0,1fr)_auto] sm:items-center">
              <Select aria-label="Kind of record" value={kind} onChange={(e) => { setKind(e.target.value as RecordKind | ''); reset() }}>
                <option value="">Everything</option>
                {(Object.keys(KIND_LABELS) as RecordKind[]).filter((k) => records.some((r) => r.kind === k)).map((k) => <option key={k} value={k}>{KIND_LABELS[k][1]}</option>)}
              </Select>
              <TextInput aria-label="Find a record" placeholder="Find a tenant, unit or property" value={search} onChange={(e) => { setSearch(e.target.value); reset() }} />
              {blanks > 0 && <Button variant="ghost" className="border border-border bg-card" onClick={() => { setDecisions((d) => fillBlanks(ofKind, d)); setAsked((x) => x + 1) }}>Fill {blanks} blanks from the files</Button>}
            </div>
          </div>

          <div className="space-y-3">
            {shown.slice(0, limit).map((r) => <RecordCard key={r.key} r={r} given={decisions[r.key]} onChange={(over) => answer(r.key, over)} />)}
            {shown.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">{view === 'answer' ? 'Nothing is waiting for you.' : 'Nothing here.'}</p>}
            {shown.length > limit && <Button variant="ghost" onClick={() => setLimit((n) => n + PAGE * 2)}>Show more ({shown.length - limit} left)</Button>}
          </div>

          <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-20 border-t border-border bg-card px-4 py-2.5 shadow-lg md:left-auto md:right-6 md:bottom-4 md:rounded-lg md:border">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p role="status" className="text-sm text-muted-foreground">{stale ? 'Checking your answers…' : plan.counts.loads === 0 ? 'Nothing to load' : `${plan.counts.loads} ${plan.counts.loads === 1 ? 'record' : 'records'} ready`}</p>
              <Button disabled={stale || load.isPending || plan.writes === 0 || plan.blocking.length > 0} onClick={() => setConfirming(true)}>Load…</Button>
            </div>
          </div>
          <ConfirmDialog open={confirming} onOpenChange={setConfirming} pending={load.isPending} pendingLabel="Loading…" confirmLabel="Load it" onConfirm={() => load.mutate()}
            title={`Load ${plan.counts.loads} ${plan.counts.loads === 1 ? 'record' : 'records'}?`}
            description={`${moves === 0 ? 'No tenant’s next bill changes.' : `${monthName(plan.next_bill_month)} bills go from ${usd(plan.totals.before)} to ${usd(plan.totals.after)} across ${moves} ${moves === 1 ? 'lease' : 'leases'}.`} Everything loads together, or nothing does. ${records.filter(needsAnswer).length ? `${records.filter(needsAnswer).length} records still need an answer and are left out.` : ''}`} />
        </>
      )}
    </div>
  )
}
