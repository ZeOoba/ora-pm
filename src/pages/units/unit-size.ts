import { formatSF } from '../../lib/format'

/** What a new size does to shared costs, in words. A lease that states its own percentage does not use the size for its share. */
export function sizeEffect(was: number, now: number, denominator: number | null): string | null {
  if (!Number.isFinite(now) || now <= 0 || now === was) return null
  const pct = (sf: number) => `${((sf / (denominator as number)) * 100).toFixed(2)}%`
  const share = denominator && denominator > 0
    ? now > denominator ? `The suite would be larger than the property's CAM denominator (${formatSF(denominator)}). Correct that on the property too.`
      : `The suite's share of CAM goes from ${pct(was)} to ${pct(now)} of ${formatSF(denominator)}, unless its lease states a percentage.`
    : 'This property has no CAM denominator, so size sets no CAM share yet.'
  return `${share} An expense stop per SF also uses the size. That applies to CAM reconciliations you run from now on, for any year. Rent, CAM estimates and charges already posted stay as they are.`
}
