import { toast } from 'sonner'
import { Button } from '../../src/components/ui/Button'
import { BankingPage as RealBankingPage } from '../../src/pages/banking/BankingPage'
import { router } from '../../src/router'
import type { SampleFile } from '../seed/context'

declare global {
  interface Window { __trialSamples?: SampleFile[] }
}

/** Opens the page the file is for and drops it in the page's own file box, as if the visitor had chosen it. */
async function putInBox(f: SampleFile) {
  await router.navigate(f.open)
  for (let i = 0; i < 50; i++) {
    const box = document.querySelector<HTMLInputElement>('main input[type=file]')
    if (box) {
      const files = new DataTransfer()
      files.items.add(new File([f.text], f.name, { type: 'text/csv' }))
      box.files = files.files
      box.dispatchEvent(new Event('change', { bubbles: true }))
      return
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  toast('The page has no file box right now. Open the Match tab and try again.')
}

function download(f: SampleFile) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([f.text], { type: 'text/csv' }))
  a.download = f.name
  a.click()
}

/** The real page, with the sample statement on offer above it. A visitor has no bank to download one from. */
export function BankingPage() {
  return (
    <>
      {(window.__trialSamples ?? []).map((f) => (
        <div key={f.name} className="trial-sample">
          <p><strong>Sample file</strong><br />{f.title}</p>
          <Button onClick={() => void putInBox(f)}>Use this statement</Button>
          <Button variant="ghost" onClick={() => download(f)}>Download it</Button>
        </div>
      ))}
      <RealBankingPage />
    </>
  )
}
