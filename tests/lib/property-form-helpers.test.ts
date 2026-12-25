import { describe, expect, it } from 'vitest'
import { changedPropertyFields, type PropertyFormState } from '../../src/pages/properties/property-form-helpers'

const form: PropertyFormState = { name: 'Sample Park', address: '1 Main St', city: 'Sampletown', state: 'OH', zip: '', property_type: 'industrial', total_sf: '1000', cam_denominator_rsf: '', entity_llc: 'Sample LLC', notes: '' }

describe('changedPropertyFields', () => {
  it('sends only what changed, a cleared field as null, and nothing for spaces', () => {
    expect(changedPropertyFields(form, { ...form, city: ' Sampletown ', notes: '  ' })).toEqual({})
    expect(changedPropertyFields(form, { ...form, total_sf: '', entity_llc: '', state: 'ky' })).toEqual({ total_sf: null, entity_llc: null, state: 'KY' })
  })
})
