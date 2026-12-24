import type { HealthCheck, HealthSeverity } from '../../../server/lib/data-health'

export const SEVERITY_LABEL: Record<HealthSeverity, string> = { high: 'High', medium: 'Medium', low: 'Low' }
export const SEVERITY_RANK: Record<HealthSeverity, number> = { high: 0, medium: 1, low: 2 }

/** Percent of record-checks that passed; null when no record was checked. Never rounds up to 100 while something is wrong. */
export function completeness(checks: Pick<HealthCheck, 'examined' | 'found'>[]): number | null {
  const examined = checks.reduce((s, c) => s + c.examined, 0)
  const found = checks.reduce((s, c) => s + c.found, 0)
  if (examined === 0) return null
  return Math.floor(((examined - found) / examined) * 1000) / 10
}
