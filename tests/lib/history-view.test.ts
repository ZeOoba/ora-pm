import { describe, expect, it } from 'vitest'
import { describeChanges, recordHref, type RecordChange } from '../../src/pages/history/history-view'

const id = '00000000-0000-4000-8000-000000000001'
const row = (action: RecordChange['action'], changes: RecordChange['changes'], table_name = 'leases'): RecordChange =>
  ({ id: 1, changed_at: '2026-01-01T00:00:00Z', actor: null, table_name, record_id: id, action, label: 'x', changes })

describe('describeChanges', () => {
  it('says what a field was and is, in words', () => {
    expect(describeChanges(row('update', {
      base_rent_monthly: { from: 1000, to: '1050.50' }, end_date: { from: '2026-12-31', to: '2099-12-31' }, notes: { from: null, to: 'Call first' },
      proportionate_share_pct: { from: 0.123456, to: 0.2 }, year_built: { from: 1998, to: null },
    }))).toEqual([
      'Base rent monthly: $1,000.00 → $1,050.50', 'End date: Dec 31, 2026 → Month to month', 'Notes: blank → Call first',
      'Proportionate share pct: 0.123456 → 0.2', 'Year built: 1998 → blank',
    ])
  })
  it('never shows an internal id', () => {
    expect(describeChanges(row('update', { auth_user_id: { from: null, to: id }, unit_id: { from: id, to: id.replace('1', '2') } }))).toEqual(['Portal access: set', 'Unit: changed'])
    expect(describeChanges(row('update', { auth_user_id: { from: id, to: null } }))).toEqual(['Portal access: removed'])
    expect(describeChanges(row('insert', { tenant_id: { from: null, to: id }, status: { from: null, to: 'active' }, notes: { from: null, to: '' } }))).toEqual(['Status: active'])
  })
  it('lists what a deleted record held, and does not link to it', () => {
    const gone = row('delete', { name: { from: 'Sample Park', to: null } }, 'properties')
    expect(describeChanges(gone)).toEqual(['Name: Sample Park'])
    expect(recordHref(gone)).toBeNull()
    expect(recordHref(row('update', {}))).toBe(`/leases/${id}`)
    expect(recordHref(row('update', {}, 'units'))).toBeNull()
  })
})
