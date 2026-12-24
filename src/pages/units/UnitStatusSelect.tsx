import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Select } from '../../components/form/inputs'
import type { Unit, UnitStatus } from '../../types'

const OPTIONS: { value: UnitStatus; label: string }[] = [
  { value: 'vacant', label: 'Vacant' }, { value: 'occupied', label: 'Occupied' }, { value: 'notice', label: 'Notice' }, { value: 'unavailable', label: 'Unavailable' },
]

/** Status only. A unit's size sets its lease's share of expenses, so it is not a quick edit. */
export function UnitStatusSelect({ unit }: { unit: Pick<Unit, 'id' | 'property_id' | 'suite' | 'status'> }) {
  const qc = useQueryClient()
  const mutation = useMutation<unknown, Error, UnitStatus, UnitStatus>({
    onMutate: () => unit.status,
    mutationFn: (status) => api.put(`/units/${unit.id}`, { status }),
    onSuccess: (_res, status, before) => {
      // Saved on the first change, so a slip can be taken back at once.
      toast.success(`Suite ${unit.suite} marked ${status}`, status === before ? undefined : { action: { label: 'Undo', onClick: () => mutation.mutate(before as UnitStatus) } })
      return Promise.all(['units', 'property', 'properties', 'rent-roll'].map((k) => qc.invalidateQueries({ queryKey: [k] })))
    },
    onError: (e) => toast.error(`Failed to update suite ${unit.suite}: ${e.message}`),
  })
  return (
    <Select aria-label={`Status of suite ${unit.suite}`} className="min-w-32 max-w-40 py-1" disabled={mutation.isPending}
      value={mutation.isPending ? mutation.variables : unit.status} onChange={(e) => mutation.mutate(e.target.value as UnitStatus)}>
      {OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </Select>
  )
}
