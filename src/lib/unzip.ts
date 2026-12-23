// The CSV files inside a .zip, read in the browser (and by scripts/company-data/load.ts in Node). Stored and deflated
// entries only, which is what every ordinary zip program writes. Sizes are checked before and after unpacking.
export type ZipEntry = { name: string; bytes: Uint8Array }

export async function unzip(data: ArrayBuffer, opts: { maxBytes: number; want: (name: string) => boolean }): Promise<ZipEntry[]> {
  const v = new DataView(data)
  // The directory's own address is in the last record, before a comment of at most 65,535 bytes.
  let end = -1
  for (let i = data.byteLength - 22; i >= Math.max(0, data.byteLength - 22 - 65_535); i--) if (v.getUint32(i, true) === 0x06054b50) { end = i; break }
  if (end < 0) throw new Error('This is not a zip file, or it is damaged.')
  const count = v.getUint16(end + 10, true)
  let at = v.getUint32(end + 16, true)
  if (count === 0xffff || at === 0xffffffff) throw new Error('This zip file is too large.')
  const out: ZipEntry[] = []
  let total = 0
  for (let i = 0; i < count; i++) {
    if (at + 46 > data.byteLength || v.getUint32(at, true) !== 0x02014b50) throw new Error('This zip file is damaged.')
    const [flags, method, packed, size, nameLen, extraLen, noteLen, local] = [v.getUint16(at + 8, true), v.getUint16(at + 10, true), v.getUint32(at + 20, true), v.getUint32(at + 24, true), v.getUint16(at + 28, true), v.getUint16(at + 30, true), v.getUint16(at + 32, true), v.getUint32(at + 42, true)]
    const name = new TextDecoder().decode(new Uint8Array(data, at + 46, nameLen))
    at += 46 + nameLen + extraLen + noteLen
    if (name.endsWith('/') || name.startsWith('__MACOSX/') || !opts.want(name)) continue
    if (flags & 1) throw new Error(`${name} is locked with a password.`)
    total += size
    if (total > opts.maxBytes) throw new Error('The files in this zip are too large to load at once.')
    if (local + 30 > data.byteLength || v.getUint32(local, true) !== 0x04034b50) throw new Error('This zip file is damaged.')
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true)
    if (start + packed > data.byteLength) throw new Error('This zip file is damaged.')
    const body = new Uint8Array(data, start, packed)
    if (method !== 0 && method !== 8) throw new Error(`${name} is packed in a way this page cannot read. Zip the files again.`)
    const bytes = method === 0 ? body : await inflate(body, size)
    if (bytes.length !== size) throw new Error(`${name} is damaged in this zip.`)
    out.push({ name, bytes })
  }
  return out
}

async function inflate(body: Uint8Array, size: number): Promise<Uint8Array> {
  const reader = new Blob([body as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const out = new Uint8Array(size)
  let n = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // More than the directory promised: stop, rather than keep unpacking.
      if (n + value.length > size) { await reader.cancel(); return new Uint8Array(0) }
      out.set(value, n)
      n += value.length
    }
  } catch { return new Uint8Array(0) }
  return n === size ? out : new Uint8Array(0)
}
