// Choose by hand what a bank line belongs to: ledger lines, the payments in a deposit, or more bank lines.
import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Select, TextInput } from '../../components/form/inputs'
import { accountLabel, centsText, dollars, errorText, itemLabel, type BankLine, type LedgerAccount, type OpenItem } from './banking-helpers'

const SHOWN = 40
const flip = (s: Set<string>, id: string) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n }

export function PickMatch({ bankAccountId, line, otherLines, items, accounts, start, onDone, onCancel }: {
  bankAccountId: string; line: BankLine; otherLines: BankLine[]; items: OpenItem[]; accounts: LedgerAccount[]; start: string[]; onDone: () => void; onCancel: () => void
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set(start))
  const [more, setMore] = useState<Set<string>>(new Set())
  const [q, setQ] = useState('')
  const [costAccount, setCostAccount] = useState('')

  const bank = line.amount_cents + otherLines.filter((l) => more.has(l.id)).reduce((s, l) => s + l.amount_cents, 0)
  const chosen = items.filter((i) => picked.has(i.id))
  const deposit = chosen.some((i) => i.source === 'undeposited')
  const whole = chosen.filter((i) => !i.can_split).reduce((s, i) => s + i.amount_cents, 0)
  const open = chosen.filter((i) => i.can_split).reduce((s, i) => s + i.amount_cents, 0)
  // The undeposited total from the start gives only what is still missing.
  const books = whole + Math.max(0, Math.min(open, bank - whole))
  const short = books - bank
  const list = useMemo(() => {
    const text = q.trim().toLowerCase()
    const far = (i: OpenItem) => Math.abs(Date.parse(i.date) - Date.parse(line.posted_date))
    const same = (i: OpenItem) => Math.sign(i.amount_cents) === Math.sign(line.amount_cents)
    // A deposit may also take a returned payment, which cancels the same payment recorded again. Those come last.
    return items.filter((i) => picked.has(i.id) || ((same(i) || (line.amount_cents > 0 && i.source === 'undeposited' && !i.can_split)) && (!text || `${itemLabel(i)} ${i.description} ${centsText(i.amount_cents)}`.toLowerCase().includes(text))))
      .sort((a, b) => Number(picked.has(b.id)) - Number(picked.has(a.id)) || Number(same(b)) - Number(same(a)) || far(a) - far(b))
  }, [items, picked, q, line])

  const save = useMutation({
    mutationFn: () => api.post(`/banking/accounts/${bankAccountId}/matches`, {
      transaction_ids: [line.id, ...more], item_ids: [...picked], adjustments: short !== 0 ? [{ account_id: costAccount, amount: centsText(short) }] : [],
    }),
    onSuccess: () => { toast.success(deposit ? 'Deposit posted and matched' : 'Matched'); onDone() },
    onError: (e) => toast.error(errorText(e)),
  })
  const ready = chosen.length > 0 && (short === 0 || (deposit && costAccount !== '')) && !(deposit && more.size > 0)

  return (
    <div className="space-y-3 rounded-md border border-border p-3 sm:p-4">
      <TextInput aria-label="Search the books" placeholder="Search by name, check number or amount" value={q} onChange={(e) => setQ(e.target.value)} />
      <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-md border border-border">
        {list.slice(0, SHOWN).map((i) => (
          <li key={i.id}>
            <label className="flex cursor-pointer items-center gap-3 p-2 text-sm">
              <input type="checkbox" className="size-4 shrink-0 accent-navy" checked={picked.has(i.id)} onChange={() => setPicked(flip(picked, i.id))} />
              <span className="min-w-0 flex-1 break-words text-foreground">{itemLabel(i)} <span className="text-muted-foreground">{formatDate(i.date)}{i.source === 'undeposited' ? ', not deposited yet' : i.source === 'opening' ? ', outstanding at the start' : ''}</span></span>
              <span className="font-mono text-foreground">{dollars(i.amount_cents)}</span>
            </label>
          </li>
        ))}
        {!list.length && <li className="p-3 text-sm text-muted-foreground">Nothing in the books fits. Record it first, or post this line to an account.</li>}
      </ul>
      {list.length > SHOWN && <p className="text-xs text-muted-foreground">{list.length - SHOWN} more; search to narrow the list.</p>}
      {!deposit && otherLines.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Split over more than one bank line?</summary>
          <ul className="mt-2 max-h-48 divide-y divide-border overflow-y-auto rounded-md border border-border">
            {otherLines.slice(0, SHOWN).map((l) => (
              <li key={l.id}>
                <label className="flex cursor-pointer items-center gap-3 p-2">
                  <input type="checkbox" className="size-4 shrink-0 accent-navy" checked={more.has(l.id)} onChange={() => setMore(flip(more, l.id))} />
                  <span className="min-w-0 flex-1 break-words text-foreground">{formatDate(l.posted_date)} {l.description}</span><span className="font-mono">{dollars(l.amount_cents)}</span>
                </label>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="text-sm text-foreground" aria-live="polite">Bank <span className="font-mono">{dollars(bank)}</span>, chosen <span className="font-mono">{dollars(books)}</span>{short !== 0 && chosen.length > 0 && <span className="text-status-danger">, off by {dollars(Math.abs(short))}</span>}</p>
      {deposit && short !== 0 && (
        <Select aria-label="Post the difference to" value={costAccount} onChange={(e) => setCostAccount(e.target.value)}>
          <option value="">Post the {dollars(Math.abs(short))} difference to, for example, processing fees…</option>
          {accounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
        </Select>
      )}
      <div className="flex gap-2">
        <Button disabled={!ready || save.isPending} onClick={() => save.mutate()}>{save.isPending ? 'Saving…' : 'Match'}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}
