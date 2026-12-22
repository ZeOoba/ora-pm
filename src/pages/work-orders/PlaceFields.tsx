import { Field } from '../../components/form/Field'
import { Select } from '../../components/form/inputs'
import { byName, type WoOptions } from './work-order-types'

export function PlaceFields({ options, propertyId, unitId, onChange }: {
  options: WoOptions | undefined; propertyId: string; unitId: string; onChange: (propertyId: string, unitId: string) => void
}) {
  const units = (options?.units ?? []).filter((u) => u.property_id === propertyId).sort((a, b) => a.suite.localeCompare(b.suite, undefined, { numeric: true }))
  return (
    <div className="grid gap-x-4 sm:grid-cols-2">
      <Field label="Property" htmlFor="wo-property" required>
        <Select id="wo-property" required value={propertyId} onChange={(e) => onChange(e.target.value, '')}>
          <option value="">Choose a property</option>
          {byName(options?.properties ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
      </Field>
      <Field label="Unit" htmlFor="wo-unit">
        <Select id="wo-unit" value={unitId} disabled={!propertyId} onChange={(e) => onChange(propertyId, e.target.value)}>
          <option value="">Whole property or shared area</option>
          {units.map((u) => <option key={u.id} value={u.id}>{u.suite}</option>)}
        </Select>
      </Field>
    </div>
  )
}
