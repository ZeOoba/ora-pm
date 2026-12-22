// The database engine, its files and the sample data ship as script files of base64 text, because a sandboxed page
// may not be allowed to fetch() anything. Each script calls window.__trialData(name, base64).
export type TrialFile = { name: string; script: string }

declare global {
  interface Window {
    __trialData?: (name: string, base64: string) => void
    __trialFiles?: TrialFile[]
  }
}

const received = new Map<string, string>()
window.__trialData = (name, base64) => { received.set(name, base64) }

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = src
    s.onload = () => { s.remove(); resolve() }
    s.onerror = () => reject(new Error(`could not load ${src}`))
    document.head.appendChild(s)
  })
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
}

export async function loadFiles(files: TrialFile[], progress: (done: number, total: number) => void): Promise<(name: string, unzip?: boolean) => Promise<ArrayBuffer>> {
  for (const [i, f] of files.entries()) {
    progress(i, files.length)
    await loadScript(f.script)
    if (!received.has(f.name)) throw new Error(`${f.script} loaded but was empty`)
  }
  progress(files.length, files.length)
  return async (name, unzip = true) => {
    const text = received.get(name)
    if (text === undefined) throw new Error(`missing ${name}`)
    received.delete(name) // several MB of text: keep only the bytes
    const bytes = fromBase64(text)
    return unzip ? gunzip(bytes) : bytes.buffer
  }
}
