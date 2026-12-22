import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { QueryState } from '../../components/QueryState'
import { amount, sourceText, type AccountLedger, type JournalEntry } from './financials-helpers'
import { CheckPanel, Notes } from './StatementView'

const PAGE = 300

function EntryDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const entry = useQuery({ queryKey: ['gl-reports', 'entry', id], queryFn: () => api.get<{ data: JournalEntry }>(`/gl-reports/entries/${id}`), enabled: !!id })
  const e = entry.data?.data
  return (
    <Dialog open={!!id} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{e ? e.memo : 'Entry'}</DialogTitle>
          <DialogDescription>
            {e ? `${formatDate(e.entry_date)} · ${sourceText(e.source, e.document?.doc_type)} · posted by ${e.posted_by}${e.reversed_by ? ` · reversed on ${formatDate(e.reversed_by.entry_date)}` : ''}` : 'Journal entry'}
          </DialogDescription>
        </DialogHeader>
        <QueryState query={entry}>
          <Table>
            <TableHeader><TableRow><TableHead>Account</TableHead><TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead></TableRow></TableHeader>
            <TableBody>
              {e?.lines.map((l) => (
                <TableRow key={l.line_no}>
                  <TableCell className="whitespace-normal">{[l.number, l.account].filter(Boolean).join(' ')}{l.memo && <span className="block text-xs text-muted-foreground">{l.memo}</span>}</TableCell>
                  <TableCell className="text-right font-mono">{l.debit_cents ? amount(l.debit_cents) : ''}</TableCell>
                  <TableCell className="text-right font-mono">{l.credit_cents ? amount(l.credit_cents) : ''}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </QueryState>
      </DialogContent>
    </Dialog>
  )
}

export function AccountDetail({ l }: { l: AccountLedger }) {
  const [shown, setShown] = useState(PAGE)
  const [open, setOpen] = useState<string | null>(null)
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{[l.account.number, l.account.name].filter(Boolean).join(' ')}</h2>
        <p className="text-sm text-muted-foreground">{l.company.name}, {l.company.basis} basis · {formatDate(l.from)} to {formatDate(l.to)} · balances are {l.normal}s unless in parentheses</p>
      </div>
      <CheckPanel ok={l.ok} checks={l.checks} problems={l.problems} />
      <Notes warnings={l.warnings} />
      {l.ok && (
        <div className="rounded-lg border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow><TableHead>Date</TableHead><TableHead>Entry</TableHead><TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead><TableHead className="text-right">Balance</TableHead></TableRow>
            </TableHeader>
            <TableBody>
              <TableRow><TableCell>{formatDate(l.from)}</TableCell><TableCell>Opening balance</TableCell><TableCell /><TableCell /><TableCell className="text-right font-mono">{amount(l.opening_cents)}</TableCell></TableRow>
              {l.rows.slice(0, shown).map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{formatDate(r.date)}</TableCell>
                  <TableCell className="min-w-40 whitespace-normal">
                    {r.entry_id ? <button type="button" className="text-left text-primary hover:underline" onClick={() => setOpen(r.entry_id)}>{r.memo}</button> : r.memo}
                    <span className="block text-xs text-muted-foreground">{sourceText(r.source)}</span>
                  </TableCell>
                  <TableCell className="text-right font-mono">{r.debit_cents ? amount(r.debit_cents) : ''}</TableCell>
                  <TableCell className="text-right font-mono">{r.credit_cents ? amount(r.credit_cents) : ''}</TableCell>
                  <TableCell className="text-right font-mono">{amount(r.balance_cents)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow><TableCell>{formatDate(l.to)}</TableCell><TableCell>Ending balance</TableCell><TableCell className="text-right font-mono">{amount(l.debit_cents)}</TableCell><TableCell className="text-right font-mono">{amount(l.credit_cents)}</TableCell><TableCell className="text-right font-mono">{amount(l.ending_cents)}</TableCell></TableRow>
            </TableFooter>
          </Table>
          {l.rows.length > shown && (
            <div className="border-t border-border p-3 text-center text-sm">
              Showing {shown} of {l.rows.length} entries. <Button variant="ghost" onClick={() => setShown((n) => n + PAGE)}>Show more</Button>
            </div>
          )}
        </div>
      )}
      <EntryDialog id={open} onClose={() => setOpen(null)} />
    </div>
  )
}
