import { useId } from 'react'
import { Badge } from '../../components/ui/Badge'
import { Card } from '../../components/ui/Card'
import type { Tone } from '../../components/ui/badge-tone'
import type { Decision } from '../../../server/lib/company-data/groups'
import type { LeaseBill, PlanRecord } from '../../../server/lib/company-data/plan'
import { KIND_LABELS, monthName, usd } from './company-data-helpers'
import { LeaseEnding } from './LeaseEnding'

const STATUS: Record<PlanRecord['status'], [string, Tone]> = {
  new: ['New', 'info'], same: ['Same', 'active'], different: ['Different', 'warning'], cannot_match: ['Not matched', 'pending'], refused: ['Cannot load', 'danger'],
}

function NextBill({ bill }: { bill: LeaseBill }) {
  const moved = bill.before !== bill.after
  return (
    <div className={`rounded-md border px-3 py-2 text-sm ${moved ? 'border-gold bg-gold/5' : 'border-border bg-muted'}`}>
      <p className="text-foreground">
        {monthName(bill.month)} bill: {moved
          ? <strong className="font-semibold">goes from <span className="font-mono">{usd(bill.before)}</span> to <span className="font-mono">{usd(bill.after)}</span></strong>
          : <>stays <span className="font-mono">{usd(bill.after)}</span></>}
        {bill.why && <span className="text-muted-foreground"> because {bill.why}</span>}
      </p>
      {moved && bill.lines.length > 0 && <p className="mt-0.5 text-xs text-muted-foreground">{bill.lines.map((l) => `${l.description} ${usd(l.cents)}`).join('; ')}</p>}
      {bill.this_month && <p className="mt-0.5 text-xs text-status-warning">If {monthName(bill.this_month.month)} is billed again, it would come to {usd(bill.this_month.after)} instead of {usd(bill.this_month.before)}.</p>}
    </div>
  )
}

function Choice({ name, label, options, value, onPick }: { name: string; label: string; options: { value: string; text: string; sub?: string }[]; value: string | null; onPick: (v: string) => void }) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-sm font-medium text-foreground">{label}</legend>
      {options.map((o) => (
        <label key={o.value} className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border border-border px-3 py-1.5 text-sm has-checked:border-gold has-checked:bg-gold/5 sm:min-h-9">
          <input type="radio" name={name} checked={value === o.value} onChange={() => onPick(o.value)} className="h-4 w-4 shrink-0" />
          <span className="min-w-0 break-words text-foreground">{o.text}{o.sub && <span className="text-muted-foreground"> · {o.sub}</span>}</span>
        </label>
      ))}
    </fieldset>
  )
}

/** `given` is what the person has answered so far: shown at once, before the server has worked out what it means. */
export function RecordCard({ r, given, onChange }: { r: PlanRecord; given: Decision | undefined; onChange: (over: Decision) => void }) {
  const id = useId()
  const [label, tone] = STATUS[r.status]
  const different = r.fields.filter((f) => f.status === 'different')
  const same = r.fields.filter((f) => f.status === 'same')
  const added = r.fields.filter((f) => f.status === 'new')
  const asks = r.candidates.length > 0 && (r.status === 'cannot_match' || r.candidates.length > 1 || r.can_be_new)
  const alone = r.status === 'cannot_match' && r.candidates.length === 0 && r.can_be_new
  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="break-words text-base font-semibold text-foreground">{r.title}</h3>
          <p className="text-xs text-muted-foreground">{KIND_LABELS[r.kind][0]}{r.where && r.where !== KIND_LABELS[r.kind][0] ? ` · ${r.where}` : ''}</p>
        </div>
        <div className="flex items-center gap-2">
          {r.loads && <Badge tone="active">{r.status === 'new' ? 'Will be added' : 'Will change'}</Badge>}
          <Badge tone={tone}>{label}</Badge>
        </div>
      </div>
      {r.problems.length > 0 && <ul className="space-y-1 text-sm text-status-danger">{r.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {r.warnings.length > 0 && <ul className="space-y-1 text-sm text-status-warning">{r.warnings.map((p) => <li key={p}>{p}</li>)}</ul>}
      {r.needs_basis && (
        <Choice name={`${id}-basis`} label="How does this company keep its books?" value={given?.basis ?? r.fields.find((f) => f.field === 'accounting_basis')?.file ?? null} onPick={(v) => onChange({ basis: v as 'accrual' | 'cash' })}
          options={[{ value: 'accrual', text: 'Accrual' }, { value: 'cash', text: 'Cash' }]} />
      )}
      {r.choices.map((d) => (
        <Choice key={d.column} name={`${id}-${d.column}`} label={`About ${d.label}`} value={String(given?.picks?.[d.column] ?? d.picked)} onPick={(v) => onChange({ picks: { [d.column]: Number(v) } })}
          options={d.options.map((o, i) => ({ value: String(i), text: o.text }))} />
      ))}
      {(asks || alone) && (
        <Choice name={`${id}-as`} label="Which record is this?" value={given?.as ?? r.answer} onPick={(as) => onChange({ as })}
          options={[...r.candidates.map((c) => ({ value: c.id, text: `This one: ${c.label}` })), ...(r.can_be_new ? [{ value: 'new', text: 'None of these. Add it as new' }] : []), { value: 'skip', text: 'Leave it out' }]} />
      )}
      {r.disputes.filter((d) => !/^note\d+$/.test(d.column)).map((d) => (
        <Choice key={d.column} name={`${id}-${d.column}`} label={`The papers disagree about ${d.label}. Which is right?`} value={String(given?.picks?.[d.column] ?? d.picked)} onPick={(v) => onChange({ picks: { [d.column]: Number(v) } })}
          options={d.options.map((o, i) => ({ value: String(i), text: o.text, sub: o.from }))} />
      ))}
      {r.settled.map((q) => (
        <div key={q.key} className={`space-y-1.5 rounded-md border px-3 py-2 text-sm ${q.question && q.state !== 'confirmed' ? 'border-gold bg-gold/5' : 'border-border'}`}>
          {q.question && <p className="font-medium text-foreground">{q.state === 'confirmed' ? 'Confirmed' : 'Unconfirmed'}: {q.question}</p>}
          <p className="break-words text-muted-foreground">The papers disagree about {q.label}: {q.values.map((v) => `${v.text}${v.from ? ` (${v.from})` : ''}`).join(' or ')}. Used: <span className="text-foreground">{q.used || 'none'}</span>{q.why ? `. ${q.why}` : ''}{q.stake ? `. At stake: ${q.stake}` : ''}</p>
          {q.question && q.column && q.options.length > 0 && <Choice name={`${id}-${q.key}`} label="Pick one to confirm it now, or load it and confirm later" value={given?.picks?.[q.column] !== undefined ? String(given.picks[q.column]) : q.state === 'confirmed' ? String(q.picked) : null} onPick={(v) => onChange({ picks: { [q.column!]: Number(v) } })}
            options={q.options.map((o, i) => ({ value: String(i), text: o.text, sub: o.from }))} />}
        </div>
      ))}
      {r.bill && <NextBill bill={r.bill} />}
      {different.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border" aria-label="Differences">
          {different.map((f) => {
            const use = f.blocked ? 'keep' : given?.fields?.[f.field] ?? f.use
            const ending = f.field === 'status' ? r.ending : null
            return (
            <li key={f.field} className="px-3 py-2.5 text-sm">
              <p className="font-medium text-foreground">{ending ? 'Has this lease ended?' : f.label}</p>
              {ending && <LeaseEnding ending={ending} />}
              <div className="mt-1 grid gap-x-4 gap-y-1.5 sm:grid-cols-2" role="radiogroup" aria-label={f.label}>
                <label className="flex min-w-0 cursor-pointer items-start gap-2"><input type="radio" className="mt-0.5 h-4 w-4 shrink-0" name={`${id}-${f.field}`} checked={use === 'keep'} onChange={() => onChange({ fields: { [f.field]: 'keep' } })} />
                  <span className="min-w-0 break-words"><span className="text-muted-foreground">Keep the app: </span>{f.app ?? <em className="text-muted-foreground">blank</em>}</span></label>
                <label className={`flex min-w-0 items-start gap-2 ${f.blocked ? 'text-muted-foreground' : 'cursor-pointer'}`}><input type="radio" className="mt-0.5 h-4 w-4 shrink-0" name={`${id}-${f.field}`} disabled={!!f.blocked} checked={use === 'file'} onChange={() => onChange({ fields: { [f.field]: 'file' } })} />
                  <span className="min-w-0 break-words"><span className="text-muted-foreground">Use the files: </span>{f.file}</span></label>
              </div>
              {f.blocked ? <p className="mt-1 text-xs text-status-warning">{f.blocked}</p> : f.note && <p className="mt-1 text-xs text-muted-foreground">{f.note}</p>}
            </li>
            )
          })}
        </ul>
      )}
      {added.length > 0 && (
        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {added.map((f) => <div key={f.field} className="flex min-w-0 gap-2"><dt className="w-32 shrink-0 text-muted-foreground">{f.label}</dt><dd className="min-w-0 break-words text-foreground">{f.file}</dd></div>)}
        </dl>
      )}
      {r.status === 'new' && (r.loads || r.ask || r.notes.includes('Left out.')) && (
        <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground sm:min-h-0"><input type="checkbox" className="h-4 w-4" checked={given?.load ?? r.loads} onChange={(e) => onChange({ load: e.target.checked })} />Add this {KIND_LABELS[r.kind][0].toLowerCase()}</label>
      )}
      {r.notes.length > 0 && <ul className="space-y-0.5 text-xs text-muted-foreground">{r.notes.filter((n) => n !== 'Left out.').map((n) => <li key={n}>{n}</li>)}</ul>}
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer py-1">Where it came from{same.length ? `, and ${same.length} matching ${same.length === 1 ? 'value' : 'values'}` : ''}</summary>
        {same.length > 0 && <p className="mb-2 break-words">Same in both: {same.map((f) => `${f.label} ${f.app}`).join('; ')}</p>}
        <ul className="space-y-1.5">
          {r.sources.map((s) => (
            <li key={`${s.file}-${s.row}`} className="break-words">
              {[s.name, s.place].filter(Boolean).join(', ') || 'No paper named'} <span>({s.file}, row {s.row}{s.confidence ? `, ${s.confidence} confidence` : ''})</span>
              {s.quote && <q className="block text-foreground">{s.quote}</q>}
            </li>
          ))}
        </ul>
      </details>
    </Card>
  )
}
