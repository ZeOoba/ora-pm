// Post a bank line the books do not have: one account, or a split such as principal, interest and escrow.
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Checkbox, Select, TextInput } from '../../components/form/inputs'
import { accountLabel, centsText, dollars, errorText, ruleText, toRuleLines, typedCents, type BankLine, type LedgerAccount, type RuleSuggestion, type SplitRow } from './banking-helpers'

const row = (over: Partial<SplitRow>): SplitRow => ({ account_id: '', amount: '', method: 'fixed', rate: '', day_count: '30/360', ...over })

export function PostLineForm({ bankAccountId, line, accounts, rule, onDone, onCancel }: {
  bankAccountId: string; line: BankLine; accounts: LedgerAccount[]; rule: RuleSuggestion | null; onDone: () => void; onCancel: () => void
}) {
  const total = Math.abs(line.amount_cents)
  const [memo, setMemo] = useState(rule?.memo ?? line.description.slice(0, 200))
  const [rows, setRows] = useState<SplitRow[]>(rule?.lines?.map((l) => row({ account_id: l.account_id, amount: centsText(line.amount_cents < 0 ? l.net_cents : -l.net_cents) })) ?? [row({ amount: centsText(total), method: 'remainder' })])
  const [remember, setRemember] = useState(false)
  const [inBooks, setInBooks] = useState<string | null>(null)
  const [text, setText] = useState(ruleText(line.description))
  const set = (i: number, over: Partial<SplitRow>) => setRows(rows.map((r, k) => (k === i ? { ...r, ...over } : r)))
  const typeOf = (id: string) => accounts.find((a) => a.id === id)?.account_type
  const left = total - rows.reduce((s, r) => s + (typedCents(r.amount) ?? 0), 0)
  const complete = rows.every((r) => r.account_id && typedCents(r.amount)) && left === 0 && memo.trim() !== ''

  const save = useMutation({
    mutationFn: async (different: boolean) => {
      const loan = rows.find((r) => r.method !== 'interest' && typeOf(r.account_id) === 'liability')?.account_id ?? null
      const lines = remember ? toRuleLines(rows, loan) : null
      if (typeof lines === 'string') throw new Error(lines)
      if (lines && text.trim().length < 3) throw new Error('Enter at least three letters of the bank\'s text to look for')
      await api.post(`/banking/accounts/${bankAccountId}/post`, { transaction_id: line.id, memo: memo.trim(), lines: rows.map((r) => ({ account_id: r.account_id, amount: centsText(typedCents(r.amount) ?? 0) })), ...(different ? { not_in_books: true } : {}) })
      if (!lines) return
      // The line is posted by now; a split that does not save only costs typing next month.
      await api.post(`/banking/accounts/${bankAccountId}/rules`, { name: memo.trim().slice(0, 80), match_text: text.trim(), direction: line.amount_cents < 0 ? 'out' : 'in', memo: memo.trim(), lines })
        .catch((e: unknown) => { toast.error(`Posted, but the suggestion was not saved: ${errorText(e)}`) })
    },
    onSuccess: () => { toast.success('Posted'); onDone() },
    onError: (e) => {
      if ((e as { body?: { data?: { in_books?: unknown[] } } }).body?.data?.in_books?.length) setInBooks(errorText(e))
      else toast.error(errorText(e))
    },
  })

  return (
    <form className="space-y-3 rounded-md border border-border p-3 sm:p-4" onSubmit={(e) => { e.preventDefault(); if (complete && !save.isPending) save.mutate(false) }}>
      <p className="text-sm text-foreground">Where did this {dollars(total)} {line.amount_cents < 0 ? 'go' : 'come from'}?</p>
      {rows.map((r, i) => (
        <div key={i} className="grid gap-2 sm:grid-cols-[1fr_9rem_auto]">
          <Select aria-label={`Account ${i + 1}`} value={r.account_id} onChange={(e) => set(i, { account_id: e.target.value, ...(rows.length > 1 && typeOf(e.target.value) === 'liability' ? { method: 'remainder' as const } : {}) })}>
            <option value="">Choose an account…</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
          </Select>
          <TextInput aria-label={`Amount ${i + 1}`} inputMode="decimal" className="text-right font-mono" value={r.amount} placeholder="0.00" onChange={(e) => set(i, { amount: e.target.value })} />
          <div className="flex gap-1">
            {left !== 0 && <Button type="button" variant="ghost" className="px-2" onClick={() => set(i, { amount: centsText((typedCents(r.amount) ?? 0) + left) })}>Put the rest here</Button>}
            {rows.length > 1 && <Button type="button" variant="ghost" className="px-2" aria-label={`Remove account ${i + 1}`} onClick={() => setRows(rows.filter((_, k) => k !== i))}>Remove</Button>}
          </div>
          {remember && (
            <div className="flex flex-wrap gap-2 sm:col-span-3">
              <Select aria-label={`Next month, account ${i + 1}`} className="sm:w-auto" value={r.method} onChange={(e) => set(i, { method: e.target.value as SplitRow['method'] })}>
                <option value="fixed">Next month: the same amount</option><option value="remainder">Next month: whatever is left</option><option value="interest">Next month: interest on the loan balance</option>
              </Select>
              {r.method === 'interest' && <>
                <TextInput aria-label="Yearly rate in percent" className="sm:w-24" inputMode="decimal" placeholder="6.25" value={r.rate} onChange={(e) => set(i, { rate: e.target.value })} />
                <Select aria-label="How the lender counts days" className="sm:w-auto" value={r.day_count} onChange={(e) => set(i, { day_count: e.target.value as SplitRow['day_count'] })}>
                  <option value="30/360">Equal months (30/360)</option><option value="actual/360">Actual days / 360</option><option value="actual/365">Actual days / 365</option>
                </Select>
              </>}
            </div>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Button type="button" variant="ghost" onClick={() => setRows([...rows, row({ amount: left > 0 ? centsText(left) : '' })])}>Add another account</Button>
        <span className={left === 0 ? 'text-muted-foreground' : 'text-status-danger'} aria-live="polite">{left === 0 ? 'Adds up' : left > 0 ? `${dollars(left)} left to place` : `${dollars(-left)} too much`}</span>
      </div>
      <TextInput aria-label="Memo" value={memo} maxLength={200} onChange={(e) => setMemo(e.target.value)} />
      <Checkbox label="Suggest this for lines like it" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
      {remember && <TextInput aria-label="When the bank's text contains" value={text} maxLength={100} onChange={(e) => setText(e.target.value)} />}
      <p className="text-xs text-muted-foreground">Money from a tenant does not go here: record it under Payments, then match it.</p>
      {inBooks && (
        <div role="alert" className="space-y-2 rounded-md border border-border p-3 text-sm text-status-warning">
          <p>{inBooks}</p>
          <Button type="button" variant="ghost" disabled={!complete || save.isPending} onClick={() => save.mutate(true)}>It is a different payment, post it</Button>
        </div>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={!complete || save.isPending}>{save.isPending ? 'Posting…' : 'Post'}</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}
