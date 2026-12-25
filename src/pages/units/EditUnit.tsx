import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useSaveMutation } from '../../lib/mutations'
import { Button } from '../../components/ui/Button'
import { Field } from '../../components/form/Field'
import { NumberInput, TextInput } from '../../components/form/inputs'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import type { Unit } from '../../types'
import { sizeEffect } from './unit-size'

export function EditUnit({ unit, denominator }: { unit: Unit; denominator: number | null }) {
  const qc = useQueryClient()
  const [opened, setOpened] = useState<Unit | null>(null)
  const [form, setForm] = useState({ suite: '', floor: '', sf: '' })
  const [error, setError] = useState<string | null>(null)
  const save = useSaveMutation({
    method: 'put', path: `/units/${unit.id}`,
    onSuccess: () => { void qc.invalidateQueries(); toast.success(`Suite ${form.suite.trim()} saved`); setOpened(null) },
  })
  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!opened) return
    const [suite, floor, sf] = [form.suite.trim(), form.floor.trim() || null, Number(form.sf)]
    if (!suite) { setError('Enter the suite.'); return }
    if (!Number.isFinite(sf) || sf <= 0) { setError('Enter the size in square feet.'); return }
    setError(null)
    const changed = { ...(suite !== opened.suite && { suite }), ...(floor !== (opened.floor ?? null) && { floor }), ...(sf !== Number(opened.sf) && { sf }) }
    if (Object.keys(changed).length === 0) { setOpened(null); return }
    save.mutate({ ...changed, version: opened.version })
  }
  const effect = opened ? sizeEffect(Number(opened.sf), Number(form.sf), denominator) : null
  const problem = error ?? save.error?.message
  return (
    <>
      <Button type="button" variant="ghost" aria-label={`Edit suite ${unit.suite}`} onClick={() => { setForm({ suite: unit.suite, floor: unit.floor ?? '', sf: String(unit.sf) }); setError(null); save.reset(); setOpened(unit) }}>Edit</Button>
      <Sheet open={opened !== null} onOpenChange={(o) => { if (!o && !save.isPending) setOpened(null) }}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Edit suite {opened?.suite}</SheetTitle>
            <SheetDescription>The tenant sees the suite name on their portal and statements.</SheetDescription>
          </SheetHeader>
          <form className="px-4 pb-4" onSubmit={submit} noValidate>
            <Field label="Suite" htmlFor="edit-unit-suite" required><TextInput id="edit-unit-suite" value={form.suite} onChange={(e) => setForm((f) => ({ ...f, suite: e.target.value }))} /></Field>
            <Field label="Floor" htmlFor="edit-unit-floor"><TextInput id="edit-unit-floor" value={form.floor} onChange={(e) => setForm((f) => ({ ...f, floor: e.target.value }))} /></Field>
            <Field label="SF" htmlFor="edit-unit-sf" required><NumberInput id="edit-unit-sf" min="1" step="any" value={form.sf} onChange={(e) => setForm((f) => ({ ...f, sf: e.target.value }))} /></Field>
            {effect && <p role="status" className="mb-3 rounded-md border border-status-warning/30 bg-status-warning/5 p-2 text-sm text-foreground">{effect}</p>}
            {problem && <p role="alert" className="mb-3 rounded-md border border-status-danger/30 bg-status-danger/5 p-2 text-sm text-status-danger">{problem}</p>}
            <div className="flex gap-3">
              <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
              <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => setOpened(null)}>Cancel</Button>
            </div>
          </form>
        </SheetContent>
      </Sheet>
    </>
  )
}
