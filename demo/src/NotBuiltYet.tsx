import { PageHeader } from '../../src/components/PageHeader'

/** Shown, in the trial build only, for a page of the app that is still just its heading (see demo/vite.config.ts). */
export function NotBuiltYet({ title }: { title: string }) {
  return (
    <div>
      <PageHeader title={title} />
      <div className="trial-unbuilt">
        <p><strong>Not built yet</strong></p>
        <p>This page is still being made. It will be here in a later trial version.</p>
      </div>
    </div>
  )
}
