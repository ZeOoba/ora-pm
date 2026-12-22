// Entry of the trial version: start the in-page server, then render the real app.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/eb-garamond/400.css'
import '@fontsource/eb-garamond/500.css'
import '@fontsource/eb-garamond/600.css'
import '@fontsource/dm-sans/400.css'
import '@fontsource/dm-sans/500.css'
import '@fontsource/dm-sans/600.css'
import '@fontsource/dm-sans/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '../../src/index.css'
import './trial.css'
import { App } from '../../src/App'
import { startEngine, WasmBlocked } from './engine'
import { adaptToSandbox } from './sandbox'
import { TrialBar } from './TrialBar'

const el = (id: string) => document.getElementById(id)

function status(text: string, fraction: number) {
  const line = el('trial-status')
  const bar = el('trial-progress') as HTMLProgressElement | null
  if (line) line.textContent = `${text}…`
  if (bar) bar.value = fraction
}

startEngine(window.__trialFiles ?? [], status).then(() => {
  adaptToSandbox()
  el('trial-loading')?.remove()
  createRoot(el('root')!).render(<StrictMode><TrialBar /><App /></StrictMode>)
}, (e: unknown) => {
  // Shown in the page; the console gets the detail.
  console.warn('Trial version did not start:', e)
  window.__trialFail?.(e instanceof WasmBlocked
    ? 'This page is not allowed to run the in-browser database (WebAssembly is blocked here). Open the trial version in a current version of Chrome, Edge, Safari or Firefox.'
    : `The trial version could not start: ${e instanceof Error ? e.message : String(e)}`)
})

declare global {
  interface Window { __trialFail?: (message: string) => void }
}
