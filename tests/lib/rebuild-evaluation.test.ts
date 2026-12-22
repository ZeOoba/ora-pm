// The whole engine on invented portfolios. Seeds 1-44 and the 'tuning' wording were used while
// writing the rules; the seeds and wording here were not. docs/rebuild.md has the larger runs.
import { describe, expect, it } from 'vitest'
import { evaluate } from '../../scripts/rebuild/evaluate'

describe('invented portfolios, wording and seeds never tuned on', () => {
  const e = evaluate([3001, 3002, 3003], true)
  it('ties every company-month to the cent when every paper is present', () => {
    expect(e.months).toBeGreaterThan(200)
    expect(e.tied).toBe(e.months)
  })
  it('is never wrong without saying so when papers are missing, unreadable or in conflict', () => {
    expect(e.damagedTied).toBeLessThan(e.damagedMonths) // the damage is real
    expect(e.silentlyWrong).toEqual([])
  })
  it('finds nearly every planted error with few false alarms', () => {
    expect(e.findings.planted).toBeGreaterThan(60)
    expect(e.findings.hits / e.findings.planted).toBeGreaterThan(0.85)
    expect(e.findings.falseAlarms / (e.findings.hits + e.findings.falseAlarms)).toBeLessThan(0.1)
  })
}, 90_000)
