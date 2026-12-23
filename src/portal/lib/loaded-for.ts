import type { QueryClient } from '@tanstack/react-query'

// Whose data the query cache holds. Outside the component: the cache outlives the portal when the app shows another
// page, and the person may have changed by the time the portal is back.
let loadedFor: string | null = null

/**
 * Empties the cache when the person changes or signs out, so nobody sees what was loaded for the one before them.
 * A refreshed session of the same person keeps it. Call it for every session, before that person's pages are shown.
 */
export function keepDataOnlyFor(userId: string | null, cache: Pick<QueryClient, 'clear'>): void {
  if (loadedFor !== null && loadedFor !== userId) cache.clear()
  loadedFor = userId
}
