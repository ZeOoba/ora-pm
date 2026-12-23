import { ChevronDown } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { Button } from '../../components/ui/Button'
import type { Company } from './financials-helpers'

/** Companies in the report. No selection means every company that has a ledger. */
export function CompanyPicker({ companies, selected, onChange }: { companies: Company[]; selected: string[]; onChange: (ids: string[]) => void }) {
  const ready = companies.filter((c) => c.has_ledger)
  const active = selected.length ? selected : ready.map((c) => c.id)
  const label = !selected.length ? `All companies (${ready.length})` : selected.length === 1 ? companies.find((c) => c.id === selected[0])?.name ?? '1 company' : `${selected.length} companies`
  const toggle = (id: string) => {
    const next = active.includes(id) ? active.filter((x) => x !== id) : [...active, id]
    if (!next.length) return
    onChange(next.length === ready.length && ready.every((c) => next.includes(c.id)) ? [] : next)
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`Companies: ${label}`} className="flex w-full items-center justify-between gap-2 rounded-md border border-navy/15 bg-card px-3 py-2 text-left text-sm text-foreground">
          <span className="truncate">{label}</span><ChevronDown className="size-4 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-80 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto p-2">
        <Button variant="ghost" className="mb-1 w-full px-2 py-1" onClick={() => onChange([])}>All companies</Button>
        <ul>
          {companies.map((c) => (
            <li key={c.id} className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <input type="checkbox" checked={active.includes(c.id)} disabled={!c.has_ledger} onChange={() => toggle(c.id)} />
                <span className="truncate">{c.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{c.has_ledger ? c.accounting_basis : 'no ledger yet'}</span>
              </label>
              {c.has_ledger && <button type="button" className="text-xs text-primary hover:underline" onClick={() => onChange([c.id])} aria-label={`Only ${c.name}`}>only</button>}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
