import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../lib/api'
import { useSaveMutation } from '../lib/mutations'
import { SectionCard } from './EntityPage'
import { TextInput } from './form/inputs'
import { Button } from './ui/Button'

type Question = {
  id: string; record_table: string; record_id: string; label: string; question: string; value_used: string; choices: { text: string; from: string }[]; why_used: string | null; money_at_stake: string | null; key_date: string | null
}
const PAGES: Record<string, string> = { leases: '/leases', tenants: '/tenants', properties: '/properties' }

/** Figures loaded while the papers disagree: one record's, or all of them. Shows nothing when none are open. */
export function OpenQuestions({ table, id }: { table?: string; id?: string }) {
  const q = useQuery({ queryKey: ['company-data-questions', table ?? 'all', id ?? 'all'], queryFn: () => api.get<{ data: Question[]; total: number }>(`/company-data/questions${id ? `?table=${table}&id=${id}` : ''}`) })
  if (q.isError) return <p role="alert" className="text-sm text-status-warning">Could not check for unconfirmed figures. Reload the page.</p>
  const list = q.data?.data ?? []
  if (!list.length) return null
  return (
    <SectionCard title={`Unconfirmed figures (${q.data!.total})`}>
      <ul className="divide-y divide-border">{list.map((x) => <Item key={x.id} x={x} link={!id} />)}</ul>
    </SectionCard>
  )
}

function Item({ x, link }: { x: Question; link: boolean }) {
  const [answer, setAnswer] = useState('')
  const save = useSaveMutation({ method: 'post', path: `/company-data/questions/${x.id}/confirm`, invalidate: [['company-data-questions']], onSuccess: () => toast.success('Confirmed'), onError: (e) => toast.error(e.message) })
  return (
    <li className="space-y-2 py-3 text-sm first:pt-0 last:pb-0">
      <p className="break-words font-medium text-foreground">{x.question}</p>
      <p className="break-words text-muted-foreground">
        In the app when this was loaded: {x.label} <span className="text-foreground">{x.value_used || 'none'}</span>. The papers say {x.choices.map((c) => `${c.text}${c.from ? ` (${c.from})` : ''}`).join(' or ')}{x.why_used ? `. ${x.why_used}` : ''}{x.money_at_stake ? `. At stake: ${x.money_at_stake}` : ''}{x.key_date ? `. Date that matters: ${x.key_date}` : ''}.
        {link && PAGES[x.record_table] && <> <Link className="text-navy underline" to={`${PAGES[x.record_table]}/${x.record_id}`}>Open the record</Link></>}
      </p>
      <form className="flex flex-col gap-2 sm:flex-row" onSubmit={(e) => { e.preventDefault(); save.mutate({ answer }) }}>
        <TextInput aria-label="Note" placeholder="Note (optional)" maxLength={500} value={answer} onChange={(e) => setAnswer(e.target.value)} />
        <Button type="submit" disabled={save.isPending} className="shrink-0">{save.isPending ? 'Saving…' : 'It is right'}</Button>
      </form>
      <p className="text-xs text-muted-foreground">If it is wrong, correct it on the record first, then confirm.</p>
    </li>
  )
}
