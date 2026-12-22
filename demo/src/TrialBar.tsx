import { useState } from 'react'
import { ConfirmDialog } from '../../src/components/ConfirmDialog'
import { router } from '../../src/router'
import { hasEntries } from './engine'

const START_PAGE = 'index.html'

/** Preferences the app keeps in the browser; a reset clears them along with the entries. */
function forgetPreferences() {
  try {
    for (const store of [localStorage, sessionStorage]) {
      for (const key of Object.keys(store)) if (key.startsWith('ora')) store.removeItem(key)
    }
  } catch { /* storage is blocked: nothing was kept */ }
}

export function TrialBar() {
  const [asking, setAsking] = useState(false)
  const [leaving, setLeaving] = useState(false)
  return (
    <div className="trial-bar" role="note">
      <button type="button" onClick={() => void router.navigate(-1)}>Back</button>
      <p><strong>Sample company, invented numbers.</strong> <span>Your entries stay only until you close or reload this page.</span></p>
      <button type="button" onClick={() => setAsking(true)}>Reset</button>
      <a href={START_PAGE} onClick={(e) => { if (hasEntries()) { e.preventDefault(); setLeaving(true) } }}>Start page</a>
      <ConfirmDialog
        open={leaving} onOpenChange={setLeaving} title="Leave the trial version?"
        description="What you entered is cleared when you leave this page." cancelLabel="Stay"
        confirmLabel="Leave" onConfirm={() => window.location.assign(START_PAGE)}
      />
      <ConfirmDialog
        open={asking} onOpenChange={setAsking} title="Start over?"
        description="Everything you entered in the trial version is cleared and the sample company comes back as it was."
        confirmLabel="Reset" onConfirm={() => { forgetPreferences(); window.location.reload() }}
      />
    </div>
  )
}
