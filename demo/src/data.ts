// The database engine, its files and the sample data ship as script files of base64 text, because a sandboxed page
// may not be allowed to fetch() anything. page.html starts them all at once; each calls window.__trialData(name, base64).
export type TrialFile = { name: string; script: string }

declare global {
  interface Window {
    __trialFiles?: TrialFile[]
    __trialReceived?: Record<string, string>
    __trialLoads?: Promise<void>[]
  }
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
  const received = window.__trialReceived ?? {}
  let done = 0
  progress(0, files.length)
  await Promise.all((window.__trialLoads ?? []).map((load) => load.then(() => progress(++done, files.length))))
  return async (name, unzip = true) => {
    const text = received[name]
    if (text === undefined) throw new Error(`missing ${name}`)
    delete received[name] // several MB of text: keep only the bytes
    const bytes = fromBase64(text)
    return unzip ? gunzip(bytes) : bytes.buffer
  }
}
