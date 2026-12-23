// The app's one query client. The month-end close reads almost everything the other pages change, so it is kept
// current here instead of on each page: any save marks it out of date, and it loads again whenever someone comes back
// to it. Bank matching and the QuickBooks comparison read the same ledger, so a save elsewhere marks them too.
import { MutationCache, QueryClient } from '@tanstack/react-query'

export function createQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    // After a failed save too: a refusal often means the figures moved. Not awaited, so no save waits for the close.
    mutationCache: new MutationCache({
      onSettled: () => {
        void client.invalidateQueries({ queryKey: ['close'] })
        // Those two pages already load again after their own saves; here they are only marked for the next visit.
        for (const key of ['banking', 'compare']) void client.invalidateQueries({ queryKey: [key], refetchType: 'none' })
      },
    }),
    defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
  })
  client.setQueryDefaults(['close'], { staleTime: 0, refetchOnMount: 'always' })
  return client
}
