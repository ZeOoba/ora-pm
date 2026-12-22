// The work list: apply the certain matches together, then settle each remaining bank line.
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { EmptyState } from '../../components/ui/EmptyState'
import { QueryState } from '../../components/QueryState'
import { PickMatch } from './PickMatch'
import { PostLineForm } from './PostLineForm'
import { ReturnedLine } from './ReturnedLine'
import { monthLabel } from '../close/close-helpers'
import { dollars, errorText, itemLabel, toSettle, type BankLine, type LedgerAccount, type OpenItem, type WorkLine, type WorkList } from './banking-helpers'

type AutoPlan = { matches: { line: BankLine; items: OpenItem[]; reason: string; posts_deposit: boolean }[]; plan_hash: string }
const PAGE = 50
const likely = (n: number) => (n >= 75 ? { tone: 'active', word: 'Likely' } as const : n >= 50 ? { tone: 'pending', word: 'Possible' } as const : { tone: 'neutral', word: 'Unlikely' } as const)

export function MatchList({ accountId, month, accounts, onChanged }: { accountId: string; month: string; accounts: LedgerAccount[]; onChanged: () => void }) {
  const list = useQuery({ queryKey: ['banking', 'work', accountId], queryFn: () => api.get<{ data: WorkList }>(`/banking/accounts/${accountId}/suggestions`) })
  const [plan, setPlan] = useState<AutoPlan | null>(null)
  const [open, setOpen] = useState<{ id: string; how: 'pick' | 'post' | 'returned' } | null>(null)
  const [shown, setShown] = useState(PAGE)
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set())
  const done = () => { setOpen(null); setPlan(null); onChanged() }
  const auto = useMutation({
    mutationFn: (hash: string | null) => api.post<{ data: AutoPlan }>(`/banking/accounts/${accountId}/matches/auto`, hash ? { apply: true, expected_plan_hash: hash } : {}),
    onSuccess: ({ data }, hash) => { if (hash) { toast.success(`${data.matches.length} matched`); done() } else setPlan(data) },
    onError: (e) => { toast.error(errorText(e)); done() },
  })
  const confirm = useMutation({
    mutationFn: (l: WorkLine) => api.post(`/banking/accounts/${accountId}/matches`, { transaction_ids: l.suggestion?.transaction_ids, item_ids: l.suggestion?.item_ids }),
    onSuccess: () => { toast.success('Matched'); done() },
    onError: (e) => { toast.error(errorText(e)); done() },
  })

  const work = list.data?.data
  const byId = new Map(work?.open_items.map((i) => [i.id, i]))
  const names = (s: { item_ids: string[] }) => s.item_ids.map((i) => { const x = byId.get(i); return x ? itemLabel(x) : '' }).join('; ')
  const accountName = (id: string) => accounts.find((a) => a.id === id)?.qb_name ?? 'account'
  const { waiting, together } = toSettle(work?.lines ?? [], seen)
  if (waiting.some((l) => !seen.has(l.id))) setSeen(new Set([...seen, ...waiting.map((l) => l.id)]))
  const imported = work?.months.includes(month) ?? true
  return (
    <QueryState query={list}>
      {work && together && (
        <Card className="space-y-3 p-4 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">{work.certain_count} certain match{work.certain_count === 1 ? '' : 'es'}</h2>
              <p className="text-sm text-muted-foreground">Exact amount, clear evidence, and nothing else fits. Look them over, then apply them together.</p>
            </div>
            {!plan && <Button disabled={auto.isPending} onClick={() => auto.mutate(null)}>Look them over</Button>}
          </div>
          {plan && (
            <>
              <ul className="max-h-96 divide-y divide-border overflow-y-auto rounded-md border border-border">
                {plan.matches.map((m) => (
                  <li key={m.line.id} className="p-3 text-sm">
                    <div className="flex justify-between gap-3"><span className="min-w-0 break-words text-foreground">{formatDate(m.line.posted_date)} {m.line.description}</span><span className="font-mono text-foreground">{dollars(m.line.amount_cents)}</span></div>
                    <p className="break-words text-muted-foreground">{m.items.map(itemLabel).join('; ')}</p>
                    <p className="text-xs text-muted-foreground">{m.reason}{m.posts_deposit ? '. Posts the deposit.' : '.'}</p>
                  </li>
                ))}
              </ul>
              <div className="flex gap-2">
                <Button disabled={auto.isPending || !plan.matches.length} onClick={() => auto.mutate(plan.plan_hash)}>{auto.isPending ? 'Applying…' : `Apply ${plan.matches.length}`}</Button>
                <Button variant="ghost" onClick={() => setPlan(null)}>Not now</Button>
              </div>
            </>
          )}
        </Card>
      )}
      {work && !imported && (work.lines.length
        ? <Card className="p-4 text-sm text-foreground sm:p-6">The {monthLabel(month)} statement is not imported yet. These lines are from other months.</Card>
        : <Card><EmptyState title={`The ${monthLabel(month)} statement is not imported yet`} message="Import it above. If the bank shows no activity that month, go to Reconcile and enter the ending balance." /></Card>)}
      {work && imported && !work.lines.length && <Card><EmptyState title="Every bank line is matched" message="Import the next statement, or finish the reconciliation." /></Card>}
      {waiting.length > 0 && (
        <Card className="p-4 sm:p-6">
          <h2 className="text-base font-semibold text-foreground">{waiting.length} line{waiting.length === 1 ? '' : 's'} for you to settle</h2>
          <ul className="mt-3 divide-y divide-border">
            {waiting.slice(0, shown).map((l) => {
              const s = l.suggestion
              const active = open?.id === l.id ? open.how : null
              return (
                <li key={l.id} className="space-y-2 py-4">
                  <div className="flex justify-between gap-3 text-sm">
                    <span className="min-w-0 break-words text-foreground"><span className="text-muted-foreground">{formatDate(l.posted_date)}</span> {l.description}</span>
                    <span className="font-mono text-foreground">{dollars(l.amount_cents)}</span>
                  </div>
                  {!active && s && (
                    <div className="text-sm">
                      <p className="break-words text-foreground">{s.certain ? <Badge tone="active">Certain</Badge> : <Badge tone={likely(s.confidence).tone}>{likely(s.confidence).word}, {s.confidence}%</Badge>} {names(s)}</p>
                      <p className="text-muted-foreground">{s.reason}</p>
                    </div>
                  )}
                  {!active && l.rule && <p className="break-words text-sm text-muted-foreground">{l.rule.problem ?? `Like last time, "${l.rule.name}": ${l.rule.lines?.map((x) => `${accountName(x.account_id)} ${dollars(Math.abs(x.net_cents))}`).join(', ')}`}</p>}
                  {!active && l.hint && <p className="text-sm text-status-warning">{l.hint}</p>}
                  {!active && (
                    <div className="flex flex-wrap gap-2">
                      {s && s.confidence >= 50 && <Button disabled={confirm.isPending} onClick={() => confirm.mutate(l)}>{s.kind === 'deposit' ? 'Yes, post this deposit' : 'Yes, match'}</Button>}
                      {l.rule?.lines && <Button onClick={() => setOpen({ id: l.id, how: 'post' })}>Review and post</Button>}
                      <Button variant="ghost" onClick={() => setOpen({ id: l.id, how: 'pick' })}>Find it in the books</Button>
                      {!l.rule?.lines && <Button variant="ghost" onClick={() => setOpen({ id: l.id, how: 'post' })}>Post it to an account</Button>}
                      {l.amount_cents < 0 && <Button variant="ghost" onClick={() => setOpen({ id: l.id, how: 'returned' })}>A tenant payment came back</Button>}
                    </div>
                  )}
                  {active === 'pick' && <PickMatch bankAccountId={accountId} line={l} otherLines={work?.lines.filter((x) => x.id !== l.id && Math.sign(x.amount_cents) === Math.sign(l.amount_cents)) ?? []}
                    items={work?.open_items ?? []} accounts={accounts} start={s && s.transaction_ids.length === 1 ? s.item_ids : []} onDone={done} onCancel={() => setOpen(null)} />}
                  {active === 'returned' && <ReturnedLine line={l} onDone={done} onCancel={() => setOpen(null)} />}
                  {active === 'post' && <PostLineForm bankAccountId={accountId} line={l} accounts={accounts} rule={l.rule?.lines ? l.rule : null} onDone={done} onCancel={() => setOpen(null)} />}
                </li>
              )
            })}
          </ul>
          {waiting.length > shown && <Button variant="ghost" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, waiting.length - shown)} more</Button>}
        </Card>
      )}
    </QueryState>
  )
}
