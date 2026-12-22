// Import a statement file: read it, ask about anything the file does not settle, then add the new lines.
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { FileDropZone } from '../../components/ui/FileDropZone'
import { Field } from '../../components/form/Field'
import { Select } from '../../components/form/inputs'
import { decodeIif } from '../books/iif-file'
import { MAX_FILE_BYTES, dollars, errorText, fileProblem } from './banking-helpers'

type Mapping = {
  skip_rows: number; date: number; date_format: 'MDY' | 'DMY' | 'YMD'; description: number[]; amount: number | null; positive_is: 'in' | 'out'
  debit: number | null; credit: number | null; direction: number | null; check_number: number | null; balance: number | null; status: number | null
}
type Choice = 'import' | 'skip'
type PlanLine = { index: number; posted_date: string; amount_cents: number; description: string; status: string; like: { posted_date: string; description: string } | null; decision: Choice | null }
type ImportPlan = {
  errors: string[]; warnings: string[]; questions: string[]; undecided: number; skipped: { row: number; reason: string }[]
  csv: { mapping: Mapping; columns: string[]; sample: string[][] } | null; lines: PlanLine[]; new_count: number; already_count: number
  money_in_cents: number; money_out_cents: number; plan_hash: string
}
type Ask = { f: { name: string; text: string }; mapping: Mapping | null; decisions: Record<string, Choice>; apply: boolean }

export function ImportStatement({ accountId, onImported }: { accountId: string; onImported: () => void }) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null)
  const [plan, setPlan] = useState<ImportPlan | null>(null)
  const [draft, setDraft] = useState<Mapping | null>(null)
  const [confirmed, setConfirmed] = useState<Mapping | null>(null)
  const [decisions, setDecisions] = useState<Record<string, Choice>>({})

  const run = useMutation({
    mutationFn: ({ f, mapping, decisions: d, apply }: Ask) => api.post<{ data: ImportPlan }>(`/banking/accounts/${accountId}/import`, {
      text: f.text, file_name: f.name, decisions: d, ...(mapping ? { mapping } : {}), ...(apply ? { apply, expected_plan_hash: plan?.plan_hash } : {}),
    }),
    onSuccess: ({ data }, ask) => {
      if (ask.apply) {
        toast.success(`${data.new_count} line${data.new_count === 1 ? '' : 's'} imported`)
        setFile(null); setPlan(null); setConfirmed(null); setDecisions({})
        onImported()
        return
      }
      setPlan(data)
      setDraft(data.csv?.mapping ?? null)
    },
    onError: (e) => {
      const data = (e as { body?: { data?: ImportPlan } }).body?.data
      if (data?.lines) setPlan(data)
      toast.error(errorText(e))
    },
  })
  const ask = (over: Partial<Ask>) => { if (file) run.mutate({ f: file, mapping: confirmed, decisions, apply: false, ...over }) }
  const pick = async (raw: File) => {
    const problem = fileProblem(raw)
    if (problem) { toast.error(problem); return }
    const f = { name: raw.name, text: decodeIif(await raw.arrayBuffer()) }
    setFile(f); setPlan(null); setConfirmed(null); setDecisions({})
    run.mutate({ f, mapping: null, decisions: {}, apply: false })
  }
  const decide = (index: number, choice: Choice) => {
    const next = { ...decisions, [index]: choice }
    setDecisions(next)
    ask({ decisions: next })
  }

  const doubtful = plan?.lines.filter((l) => l.status === 'possible_duplicate') ?? []
  const needsColumns = !!plan?.csv && (plan.questions.length > 0 || plan.errors.some((e) => /columns|date in the chosen|swapped/.test(e)))
  const settled = !!plan && !plan.questions.length
  const ready = settled && !plan.errors.length && !plan.undecided && plan.new_count > 0

  return (
    <Card className="space-y-4 p-4 sm:p-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">Import a statement</h2>
        <p className="text-sm text-muted-foreground">Download the month from the bank as CSV, OFX or QFX. Overlapping dates are fine: lines already here are left out.</p>
      </div>
      <FileDropZone onFile={(f) => void pick(f)} accept={[]} maxBytes={MAX_FILE_BYTES} hint="Drop the bank file here, or click to browse" />
      {file && <p className="text-sm text-foreground">{file.name}{run.isPending ? ', reading…' : ''}</p>}
      {plan && (
        <div className="space-y-4">
          {plan.errors.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-status-danger" aria-label="Problems">{plan.errors.map((m) => <li key={m}>{m}</li>)}</ul>}
          {needsColumns && draft && plan.csv && (
            <ColumnQuestions csv={plan.csv} questions={plan.questions} draft={draft} onChange={setDraft} pending={run.isPending} onConfirm={() => { setConfirmed(draft); ask({ mapping: draft }) }} />
          )}
          {settled && doubtful.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-foreground">Is this the same line?</h3>
              <ul className="divide-y divide-border rounded-md border border-border">
                {doubtful.map((l) => (
                  <li key={l.index} className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
                    <div className="min-w-0 flex-1 basis-60">
                      <p className="break-words text-foreground"><span className="font-mono">{dollars(l.amount_cents)}</span> {formatDate(l.posted_date)} {l.description}</p>
                      <p className="break-words text-muted-foreground">Already here: {l.like && formatDate(l.like.posted_date)} {l.like?.description}</p>
                    </div>
                    <div className="flex gap-2">
                      <Button variant={l.decision === 'skip' ? 'navy' : 'ghost'} disabled={run.isPending} onClick={() => decide(l.index, 'skip')}>Same, leave out</Button>
                      <Button variant={l.decision === 'import' ? 'navy' : 'ghost'} disabled={run.isPending} onClick={() => decide(l.index, 'import')}>Different, import</Button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {settled && plan.lines.length > 0 && (
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {([['New lines', String(plan.new_count)], ['Already here', String(plan.already_count)], ['Money in', dollars(plan.money_in_cents)], ['Money out', dollars(plan.money_out_cents)]] as const).map(([k, v]) => (
                <div key={k} className="rounded-md border border-border p-3"><dt className="text-xs text-muted-foreground">{k}</dt><dd className="font-mono text-sm text-foreground">{v}</dd></div>
              ))}
            </dl>
          )}
          {(plan.warnings.length > 0 || plan.skipped.length > 0) && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground" aria-label="Notes">
              {plan.warnings.map((m) => <li key={m}>{m}</li>)}
              {plan.skipped.slice(0, 10).map((s) => <li key={s.row}>Row {s.row} left out: {s.reason}</li>)}
              {plan.skipped.length > 10 && <li>{plan.skipped.length - 10} more rows left out</li>}
            </ul>
          )}
          {settled && !plan.errors.length && (
            <Button disabled={!ready || run.isPending} onClick={() => ask({ apply: true })}>
              {plan.new_count ? `Import ${plan.new_count} line${plan.new_count === 1 ? '' : 's'}` : plan.undecided ? 'Answer above first' : 'Nothing new to import'}
            </Button>
          )}
        </div>
      )}
    </Card>
  )
}

function ColumnQuestions({ csv, questions, draft, onChange, onConfirm, pending }: {
  csv: NonNullable<ImportPlan['csv']>; questions: string[]; draft: Mapping; onChange: (m: Mapping) => void; onConfirm: () => void; pending: boolean
}) {
  const column = (label: string, value: number | null, set: (n: number | null) => void, optional = true) => (
    <Field label={label} htmlFor={`col-${label}`}>
      <Select id={`col-${label}`} value={value ?? ''} onChange={(e) => set(e.target.value === '' ? null : Number(e.target.value))}>
        {optional && <option value="">None</option>}
        {csv.columns.map((c, i) => <option key={i} value={i}>{c}{csv.sample[0]?.[i] ? ` (${csv.sample[0][i].slice(0, 24)})` : ''}</option>)}
      </Select>
    </Field>
  )
  const two = draft.debit !== null || draft.credit !== null
  return (
    <div className="space-y-3 rounded-md border border-border p-4">
      <h3 className="text-sm font-semibold text-foreground">Check how to read this file</h3>
      <ul className="list-disc pl-5 text-sm text-muted-foreground">{questions.map((q) => <li key={q}>{q}</li>)}</ul>
      <div className="grid gap-x-4 sm:grid-cols-2">
        {column('Date', draft.date, (n) => onChange({ ...draft, date: n ?? 0 }), false)}
        <Field label="Dates are written" htmlFor="date-format">
          <Select id="date-format" value={draft.date_format} onChange={(e) => onChange({ ...draft, date_format: e.target.value as Mapping['date_format'] })}>
            <option value="MDY">Month first (01/31/2027)</option><option value="DMY">Day first (31/01/2027)</option><option value="YMD">Year first (2027-01-31)</option>
          </Select>
        </Field>
        {column('Description', draft.description[0] ?? null, (n) => onChange({ ...draft, description: n === null ? [] : [n] }))}
        <Field label="Amounts are in" htmlFor="amount-kind">
          <Select id="amount-kind" value={two ? 'two' : 'one'} onChange={(e) => onChange(e.target.value === 'two' ? { ...draft, amount: null, direction: null, debit: 0, credit: 0 } : { ...draft, amount: 0, debit: null, credit: null })}>
            <option value="one">One column</option><option value="two">Separate columns for money out and money in</option>
          </Select>
        </Field>
        {two
          ? <>{column('Money out', draft.debit, (n) => onChange({ ...draft, debit: n }))}{column('Money in', draft.credit, (n) => onChange({ ...draft, credit: n }))}</>
          : <>
              {column('Amount', draft.amount, (n) => onChange({ ...draft, amount: n }), false)}
              {draft.direction === null && (
                <Field label="A positive amount is" htmlFor="positive-is">
                  <Select id="positive-is" value={draft.positive_is} onChange={(e) => onChange({ ...draft, positive_is: e.target.value as 'in' | 'out' })}>
                    <option value="in">Money in</option><option value="out">Money out</option>
                  </Select>
                </Field>
              )}
            </>}
      </div>
      <Button disabled={pending} onClick={onConfirm}>This is right</Button>
    </div>
  )
}
