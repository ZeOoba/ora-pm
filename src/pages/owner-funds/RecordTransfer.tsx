// "Record a transfer": distributions, contributions and money between companies, after it was sent at the bank.
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { Checkbox, DateInput, Select, TextInput } from '../../components/form/inputs'
import { centralToday, signedDollars } from '../books/ar-posting-helpers'
import type { GlAccount, GlEntity } from '../books/ChartOfAccounts'
import { accountChoices, accountName, centsOf, cleanAmount, toAmount } from '../deposits/deposit-helpers'
import { CHOICES, hasFrom, hasTo, usesSplit, type Choice } from './owner-helpers'

type SplitRow = { member_id: string; name: string; share_units: number; cents: number }

function Side({ prefix, label, entities, exclude, entityId, accountId, onEntity, onAccount }: {
  prefix: string; label: string; entities: GlEntity[]; exclude?: string; entityId: string; accountId: string; onEntity: (v: string) => void; onAccount: (v: string) => void
}) {
  const chart = useQuery({ queryKey: ['gl', 'accounts', entityId], queryFn: () => api.get<{ data: GlAccount[] }>(`/gl/entities/${entityId}/accounts`), enabled: !!entityId })
  return (
    <div className="grid gap-x-4 sm:grid-cols-2">
      <Field label={label} htmlFor={`${prefix}-entity`} required>
        <Select id={`${prefix}-entity`} value={entityId} onChange={(e) => onEntity(e.target.value)}>
          <option value="">Choose a company</option>
          {entities.filter((e) => e.id !== exclude).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </Select>
      </Field>
      <Field label="Bank account" htmlFor={`${prefix}-account`} required>
        <Select id={`${prefix}-account`} value={accountId} disabled={!entityId} onChange={(e) => onAccount(e.target.value)}>
          <option value="">{chart.isLoading ? 'Loading…' : 'Choose an account'}</option>
          {accountChoices(chart.data?.data ?? [], ['asset']).map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
        </Select>
      </Field>
    </div>
  )
}

export function RecordTransfer({ entities, onClose, onDone }: { entities: GlEntity[]; onClose: () => void; onDone: () => void }) {
  const [id] = useState(() => crypto.randomUUID())
  const [choice, setChoice] = useState<Choice>('distribution')
  const [from, setFrom] = useState({ entity: '', account: '' })
  const [to, setTo] = useState({ entity: '', account: '' })
  const [date, setDate] = useState(centralToday())
  const [amount, setAmount] = useState('')
  const [reference, setReference] = useState('')
  const [memo, setMemo] = useState('')
  const [custom, setCustom] = useState(false)
  const [parts, setParts] = useState<Record<string, string>>({})
  const [reason, setReason] = useState('')
  const clean = cleanAmount(amount)
  const f = hasFrom(choice), t = hasTo(choice), s = usesSplit(choice)
  const splitEntity = f ? from.entity : to.entity
  const split = useQuery({
    queryKey: ['owner-funds', 'split', splitEntity, date, clean],
    queryFn: () => api.get<{ data: SplitRow[] }>(`/owner-funds/split?entity_id=${splitEntity}&date=${date}&amount=${clean}`),
    enabled: s && !!splitEntity && !!date && !!clean, retry: false,
  })
  const members = split.data?.data ?? []
  const valueOf = (m: SplitRow) => parts[m.member_id] ?? toAmount(m.cents)
  const partCents = members.map((m) => { const v = valueOf(m).trim(); if (/^0*(\.0*)?$/.test(v)) return 0; const a = cleanAmount(v); return a ? centsOf(a) : null })
  const partTotal = partCents.some((c) => c === null) ? null : partCents.reduce<number>((x, c) => x + (c ?? 0), 0)

  const save = useMutation({
    mutationFn: () => api.post('/owner-funds/transfers', {
      kind: choice === 'distribution' || choice === 'contribution' ? choice : 'intercompany',
      ...(choice === 'loan' || choice === 'repayment' || choice === 'equity' ? { treatment: choice } : {}),
      id, ...(f ? { from: { entity_id: from.entity, account_id: from.account } } : {}), ...(t ? { to: { entity_id: to.entity, account_id: to.account } } : {}),
      transfer_date: date, amount: clean, reference: reference || null, memo: memo || null,
      ...(s && custom ? { splits: members.map((m, i) => ({ member_id: m.member_id, amount: toAmount(partCents[i] ?? 0) })), split_reason: reason } : {}),
    }),
    onSuccess: () => { toast.success('Recorded'); onDone() },
  })
  const ready = !!clean && !!date && (!f || (!!from.entity && !!from.account)) && (!t || (!!to.entity && !!to.account))
    && (!s || (members.length > 0 && (!custom || (partTotal === centsOf(clean) && !!reason.trim()))))
  const effect = CHOICES.find((c) => c.value === choice)?.effect

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !save.isPending) onClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Record a transfer</DialogTitle>
          <DialogDescription>Record money already sent at the bank. Nothing here moves money.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); if (ready && !save.isPending) save.mutate() }}>
          <Field label="What it was" htmlFor="own-kind" required hint={effect}>
            <Select id="own-kind" value={choice} onChange={(e) => { setChoice(e.target.value as Choice); setCustom(false); setParts({}); save.reset() }}>
              {CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </Select>
          </Field>
          {f && <Side prefix="own-from" label={t ? 'From company' : 'Company'} entities={entities} exclude={t ? to.entity : undefined} entityId={from.entity} accountId={from.account} onEntity={(entity) => { setFrom({ entity, account: '' }); setParts({}) }} onAccount={(account) => setFrom({ ...from, account })} />}
          {t && <Side prefix="own-to" label={f ? 'To company' : 'Company'} entities={entities} exclude={f ? from.entity : undefined} entityId={to.entity} accountId={to.account} onEntity={(entity) => { setTo({ entity, account: '' }); setParts({}) }} onAccount={(account) => setTo({ ...to, account })} />}
          <div className="grid gap-x-4 sm:grid-cols-2">
            <Field label="Date" htmlFor="own-date" required><DateInput id="own-date" max={centralToday()} value={date} onChange={(e) => { setDate(e.target.value); setParts({}) }} /></Field>
            <Field label="Amount" htmlFor="own-amount" required error={amount && !clean ? 'Use dollars and cents, like 1,250.00' : undefined}>
              <TextInput id="own-amount" inputMode="decimal" className="font-mono" placeholder="0.00" value={amount} onChange={(e) => { setAmount(e.target.value); setParts({}) }} />
            </Field>
          </div>
          {s && split.isError && <p role="alert" className="mb-3 text-sm text-status-danger">{split.error.message}. See the Ownership tab.</p>}
          {s && members.length > 0 && (
            <fieldset className="mb-4 rounded-md border border-border p-3">
              <legend className="px-1 text-sm font-medium text-navy">Each member's share</legend>
              <ul className="space-y-2">
                {members.map((m) => (
                  <li key={m.member_id} className="flex items-center justify-between gap-3 text-sm text-foreground">
                    <span className="min-w-0">{m.name} <span className="text-xs text-muted-foreground">{(m.share_units / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 6 })}%</span></span>
                    {custom ? <div className="w-32 shrink-0"><TextInput aria-label={`Amount for ${m.name}`} inputMode="decimal" className="text-right font-mono" value={valueOf(m)} onChange={(e) => setParts({ ...parts, [m.member_id]: e.target.value })} /></div>
                      : <span className="font-mono">{signedDollars(m.cents)}</span>}
                  </li>
                ))}
              </ul>
              <div className="mt-3">
                <Checkbox label="Use different amounts" checked={custom} onChange={(e) => setCustom(e.target.checked)} />
                {custom && (
                  <>
                    <p className={partTotal === centsOf(clean ?? '0') ? 'mb-3 text-xs text-muted-foreground' : 'mb-3 text-xs text-status-danger'}>
                      {partTotal === null ? 'Check the amounts.' : `Adds up to ${signedDollars(partTotal)} of ${signedDollars(centsOf(clean ?? '0'))}.`}
                    </p>
                    <Field label="Why the split is different" htmlFor="own-reason" required><TextInput id="own-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
                  </>
                )}
              </div>
            </fieldset>
          )}
          <div className="grid gap-x-4 sm:grid-cols-2">
            <Field label="Check or reference number" htmlFor="own-ref"><TextInput id="own-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
            <Field label="Note" htmlFor="own-memo"><TextInput id="own-memo" maxLength={500} value={memo} onChange={(e) => setMemo(e.target.value)} /></Field>
          </div>
          {save.isError && <p role="alert" className="mb-3 rounded border border-status-danger/30 bg-status-danger/10 p-2 text-sm text-status-danger">{save.error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!ready || save.isPending}>{save.isPending ? 'Recording…' : 'Record'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
