// What a sandboxed page cannot do, answered in words instead of silence: saving a file, printing, signing out.
import { toast } from 'sonner'
import { router } from '../../src/router'

type Downloads = { save: (r: { filename: string; data: Blob }) => Promise<unknown> }
type Host = { use?: (name: string) => Promise<unknown> }

// Extensions the host's save dialog takes; anything else (QuickBooks .iif) is saved as text.
const SAVEABLE = /\.(csv|txt|json|pdf|xlsx|html|zip|png|jpg)$/i

export function adaptToSandbox(): void {
  const blobs = new Map<string, Blob>()
  const createUrl = URL.createObjectURL.bind(URL)
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    const url = createUrl(obj)
    if (obj instanceof Blob) { blobs.set(url, obj); setTimeout(() => blobs.delete(url), 60_000) }
    return url
  }
  const host = (window as unknown as { claude?: Host }).claude
  const click = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    const blob = this.download ? blobs.get(this.href) : undefined
    if (!blob) return click.call(this)
    if (!host?.use) {
      click.call(this)
      if (window.top !== window) toast('If no file appears, saving files is not allowed in this view.')
      return
    }
    const filename = SAVEABLE.test(this.download) ? this.download : `${this.download}.txt`
    void (async () => {
      const downloads = (await host.use!('downloads')) as Downloads | null
      if (!downloads) { toast('Saving files is not available in this view.'); return }
      try {
        await downloads.save({ filename, data: blob })
      } catch (e) {
        if ((e as { code?: string }).code !== 'declined') toast('The file could not be saved here.')
      }
    })()
  }
  window.print = () => { toast('Printing is not available in the trial version.') }

  router.subscribe(({ location }) => {
    if (location.pathname !== '/login') return
    toast('The trial version is always signed in as the sample admin.')
    void router.navigate('/', { replace: true })
  })

  // The API makes one auth client per request, each of which warns that others exist. True, and harmless here.
  const warn = console.warn
  console.warn = (...args: unknown[]) => { if (!args.some((a) => typeof a === 'string' && a.includes('Multiple GoTrueClient instances'))) warn(...args) }
}
