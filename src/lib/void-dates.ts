// Dating a void: by default the day of the thing itself, so the month that was wrong is the month that gets fixed.
// A closed month cannot change, so then it is the first open day after it.
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from './api'
import { formatDate } from './format'

export type VoidDates = { from: string; today: string; locked: string[] }

const ym = (day: string) => day.slice(0, 7)
const monthName = (day: string) => new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })

/** The first day on or after `day` whose month is open. The database moves a date the same way (gl_first_open_date). */
export function firstOpenDay(day: string, locked: string[]): string {
  let d = day
  while (locked.includes(ym(d))) {
    const [y, m] = d.split('-').map(Number)
    d = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  }
  return d
}

export function defaultVoidDate({ from, today, locked }: VoidDates): string {
  const open = firstOpenDay(from, locked)
  return open <= today ? open : today
}

/** Which month a void with this date changes, in words. */
export function voidMonthText(date: string, { from, locked }: VoidDates): string {
  const lands = firstOpenDay(date, locked)
  const closed = lands !== date ? date : date === firstOpenDay(from, locked) && date !== from ? from : null
  return closed ? `${monthName(closed)} is closed, so this changes ${monthName(lands)}, dated ${formatDate(lands)}.` : `This changes ${monthName(lands)}.`
}

/** The dates for the record voided at `path` (null: nothing is being voided), and the one chosen. */
export function useVoidDate(path: string | null) {
  const q = useQuery({ queryKey: ['void-dates', path], queryFn: () => api.get<{ data: VoidDates }>(`${path}-dates`), enabled: path !== null, staleTime: 0, gcTime: 0 })
  const [typed, setTyped] = useState<string | null>(null)
  const dates = q.data?.data
  const date = typed ?? (dates ? defaultVoidDate(dates) : '')
  return { dates, date, setDate: setTyped, error: q.error, text: dates && date ? voidMonthText(date, dates) : undefined, inClosedMonth: !!dates && !!date && firstOpenDay(date, dates.locked) !== date }
}
