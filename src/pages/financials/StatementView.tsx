import { Link } from 'react-router'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { amount, cellText, drillParams, type Check, type RowKind, type Statement } from './financials-helpers'

const TEXT: Record<RowKind, string> = {
  heading: 'pt-4 font-display text-base font-semibold',
  group: 'font-medium',
  account: '',
  subtotal: 'font-medium',
  total: 'font-semibold',
  grand: 'font-semibold',
}
// Total rows carry a rule above the amounts, as on a printed statement.
const RULE: Partial<Record<RowKind, string>> = { subtotal: 'border-t border-border', total: 'border-t border-foreground/40', grand: 'border-t border-foreground/40' }

/** Whether the statement proves itself, in words first; the arithmetic is one click away. */
export function CheckPanel({ ok, checks, problems }: { ok: boolean; checks: Check[]; problems: string[] }) {
  const failed = checks.some((c) => !c.ok)
  return (
    <div role={ok ? 'status' : 'alert'} className={`rounded-lg border px-4 py-3 text-sm ${ok ? 'border-status-active/30 bg-status-active/5' : 'border-status-danger/40 bg-status-danger/5'}`}>
      {ok
        ? <p className="font-medium text-status-active">Checked: these figures agree with the ledger to the cent.</p>
        : <>
            <p className="font-medium text-status-danger">{failed ? 'This statement does not add up, so no figures are shown.' : 'There are no figures for this choice.'}</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-foreground">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </>}
      {checks.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-muted-foreground">What was checked</summary>
          <ul className="mt-2 space-y-1 text-xs text-foreground">
            {checks.flatMap((c) => c.items.map((i) => (
              <li key={`${c.id}-${i.column}`} className={i.left_cents === i.right_cents ? '' : 'font-medium text-status-danger'}>
                {c.label}, {i.column}: <span className="font-mono">{amount(i.left_cents)}</span> {i.left_cents === i.right_cents ? 'agrees with' : 'does not agree with'} <span className="font-mono">{amount(i.right_cents)}</span>
              </li>
            )))}
          </ul>
        </details>
      )}
    </div>
  )
}

export function Notes({ warnings }: { warnings: string[] }) {
  if (!warnings.length) return null
  return (
    <div className="rounded-lg border border-status-warning/30 bg-status-warning/5 px-4 py-3 text-sm">
      <p className="font-medium text-status-warning">Please note</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-foreground">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>
    </div>
  )
}

export function StatementView({ s }: { s: Statement }) {
  const review = s.treatments.filter((t) => t.review).length
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{s.title}</h2>
        <p className="text-sm text-muted-foreground">{s.companies.length === 1 ? s.companies[0].name : `${s.companies.length} companies`} · {s.period}</p>
        <p className={s.basis === 'mixed' ? 'text-sm font-medium text-status-warning' : 'text-sm text-muted-foreground'}>{s.basis_label}</p>
      </div>
      <CheckPanel ok={s.ok} checks={s.checks} problems={s.problems} />
      <Notes warnings={s.warnings} />
      {s.ok && (
        <div className="rounded-lg border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="sticky left-0 z-10 bg-card">Account</TableHead>
                {s.columns.map((c) => (
                  <TableHead key={c.key} className="h-auto py-2 text-right align-bottom">
                    <span className="block text-foreground">{c.label}</span>
                    {c.sub && <span className="block font-normal">{c.sub}</span>}
                    {c.status === 'unavailable' && <span className="block font-normal text-status-warning">not available</span>}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {s.rows.map((r) => {
                const bg = r.kind === 'grand' ? 'bg-muted' : 'bg-card'
                return (
                  <TableRow key={r.id} className="border-0 hover:bg-transparent">
                    <TableCell className={`sticky left-0 z-10 max-w-44 whitespace-normal text-foreground sm:max-w-none ${bg} ${TEXT[r.kind]}`} style={{ paddingLeft: `${0.5 + r.depth}rem` }}>{r.label}</TableCell>
                    {s.columns.map((c, i) => {
                      const v = r.values[i]
                      const drill = v === null ? null : drillParams(c, r)
                      return (
                        <TableCell key={c.key} className={`text-right font-mono text-foreground ${bg} ${TEXT[r.kind]} ${RULE[r.kind] ?? ''}`}>
                          {drill ? <Link to={`?${drill}`} className="hover:underline" aria-label={`${r.label}, ${c.label}: ${cellText(c, v)}. Show entries`}>{cellText(c, v)}</Link> : cellText(c, v)}
                        </TableCell>
                      )
                    })}
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {s.ok && s.treatments.length > 0 && (
        <details className="rounded-lg border border-border bg-card px-4 py-3 text-sm">
          <summary className="cursor-pointer font-medium text-foreground">How accounts were treated{review ? ` (${review} to check)` : ''}</summary>
          <p className="mt-2 text-muted-foreground">Placement follows the QuickBooks account type and the account name.</p>
          <Table>
            <TableHeader><TableRow><TableHead>Account</TableHead><TableHead>Shown as</TableHead><TableHead>Why</TableHead></TableRow></TableHeader>
            <TableBody>
              {s.treatments.map((t) => (
                <TableRow key={`${t.account}|${t.shown_as}|${t.reason}`}>
                  <TableCell className="whitespace-normal">{t.account}{t.companies.length < s.companies.length && <span className="block text-xs text-muted-foreground">{t.companies.join(', ')}</span>}</TableCell>
                  <TableCell className="whitespace-normal">{t.shown_as}</TableCell>
                  <TableCell className="whitespace-normal">{t.reason}{t.review && <span className="block text-xs font-medium text-status-warning">Please check</span>}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </details>
      )}
    </div>
  )
}
