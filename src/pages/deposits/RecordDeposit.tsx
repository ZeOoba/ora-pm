// "Record a deposit": one form for everything that can happen to a deposit. It records what was done at the bank.
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { centralToday, signedDollars } from '../books/ar-posting-helpers'
import type { GlAccount } from '../books/ChartOfAccounts'
import { accountChoices, accountName, cleanAmount, kindOf, KINDS, toAmount, type DepositKind } from './deposit-helpers'
import type { LeaseInfo } from './OpeningList'

export function RecordDeposit({ leases, available, accounts, initialLease, onClose, onDone }: {
  leases: LeaseInfo[]; available: Map<string, number>; accounts: GlAccount[]; initialLease: string; onClose: () => void; onDone: () => void
}) {
  // One id per open form: pressing the button twice, or again after a lost connection, records once.
  const [id] = useState(() => crypto.randomUUID())
  const [leaseId, setLeaseId] = useState(initialLease)
  const [kind, setKind] = useState<DepositKind>('received')
  const [date, setDate] = useState(centralToday())
  const [amount, setAmount] = useState('')
  const [accountId, setAccountId] = useState('')
  const [toLease, setToLease] = useState('')
  const [reference, setReference] = useState('')
  const [memo, setMemo] = useState('')
  const [separate, setSeparate] = useState('')
  const [askSeparate, setAskSeparate] = useState(false)
  const k = kindOf(kind)
  const clean = cleanAmount(amount)
  const canUse = available.get(leaseId) ?? 0
  const out = kind !== 'received' && kind !== 'interest'

  const save = useMutation({
    mutationFn: () => api.post('/deposits/events', {
      kind, id, lease_id: leaseId, event_date: date, amount: clean, reference: reference || null, memo: memo || null,
      ...(k.accountTypes ? { account_id: accountId } : {}), ...(kind === 'transferred_lease' ? { to_lease_id: toLease } : {}),
      ...(kind === 'received' && askSeparate && separate.trim() ? { separate_reason: separate } : {}),
    }),
    onSuccess: () => { toast.success('Recorded'); onDone() },
    onError: (e: Error) => { if (/separate money/.test(e.message)) setAskSeparate(true) },
  })
  const ready = !!leaseId && !!clean && !!date && (!k.accountTypes || !!accountId) && (kind !== 'transferred_lease' || !!toLease) && (!askSeparate || !!separate.trim())
  const leaseOption = (l: LeaseInfo) => <option key={l.lease_id} value={l.lease_id}>{l.tenant} ({l.property}, suite {l.suite})</option>

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !save.isPending) onClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Record a deposit</DialogTitle>
          <DialogDescription>Record what already happened. Nothing here moves money.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); if (ready && !save.isPending) save.mutate() }}>
          <Field label="Lease" htmlFor="dep-lease" required>
            <Select id="dep-lease" value={leaseId} onChange={(e) => { setLeaseId(e.target.value); setSeparate(''); setAskSeparate(false); save.reset() }}>
              <option value="">Choose a lease</option>
              {leases.map(leaseOption)}
            </Select>
          </Field>
          <Field label="What happened" htmlFor="dep-kind" required hint={k.effect}>
            <Select id="dep-kind" value={kind} onChange={(e) => { setKind(e.target.value as DepositKind); setAccountId(''); setSeparate(''); setAskSeparate(false); save.reset() }}>
              {KINDS.map((x) => <option key={x.kind} value={x.kind}>{x.label}</option>)}
            </Select>
          </Field>
          <div className="grid gap-x-4 sm:grid-cols-2">
            <Field label="Date" htmlFor="dep-date" required><DateInput id="dep-date" max={centralToday()} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
            <Field label="Amount" htmlFor="dep-amount" required error={amount && !clean ? 'Use dollars and cents, like 1,250.00' : undefined}
              hint={out && leaseId ? `${signedDollars(canUse)} available` : undefined}>
              <TextInput id="dep-amount" inputMode="decimal" className="font-mono" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
              {out && canUse > 0 && <button type="button" className="mt-1 text-xs text-navy underline" onClick={() => setAmount(toAmount(canUse))}>Use the full deposit</button>}
            </Field>
          </div>
          {k.accountTypes && (
            <Field label={k.accountLabel ?? 'Account'} htmlFor="dep-account" required>
              <Select id="dep-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">Choose an account</option>
                {accountChoices(accounts, k.accountTypes).map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
              </Select>
            </Field>
          )}
          {kind === 'transferred_lease' && (
            <Field label="New lease" htmlFor="dep-to" required>
              <Select id="dep-to" value={toLease} onChange={(e) => setToLease(e.target.value)}>
                <option value="">Choose a lease</option>
                {leases.filter((l) => l.lease_id !== leaseId).map(leaseOption)}
              </Select>
            </Field>
          )}
          <div className="grid gap-x-4 sm:grid-cols-2">
            <Field label="Check or reference number" htmlFor="dep-ref"><TextInput id="dep-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
            <Field label="Note" htmlFor="dep-memo"><TextInput id="dep-memo" maxLength={500} value={memo} onChange={(e) => setMemo(e.target.value)} /></Field>
          </div>
          {askSeparate && (
            <Field label="Why is this separate from the deposit already billed?" htmlFor="dep-sep" required>
              <TextInput id="dep-sep" maxLength={500} value={separate} onChange={(e) => setSeparate(e.target.value)} />
            </Field>
          )}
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
