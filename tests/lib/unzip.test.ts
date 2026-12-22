import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { unzip } from '../../src/lib/unzip'

/** A zip written by hand: [name, text, stored?, claimed size?]. */
function zip(entries: [string, string, boolean?, number?][], comment = ''): ArrayBuffer {
  const parts: Buffer[] = []
  const dir: Buffer[] = []
  let at = 0
  for (const [name, text, stored, claim] of entries) {
    const raw = Buffer.from(text)
    const body = stored ? raw : deflateRawSync(raw)
    const n = Buffer.from(name)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(stored ? 0 : 8, 8); head.writeUInt32LE(body.length, 18); head.writeUInt32LE(claim ?? raw.length, 22); head.writeUInt16LE(n.length, 26)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(stored ? 0 : 8, 10); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(claim ?? raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42)
    parts.push(head, n, body); dir.push(c, n)
    at += 30 + n.length + body.length
  }
  const d = Buffer.concat(dir)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(d.length, 12); end.writeUInt32LE(at, 16); end.writeUInt16LE(comment.length, 20)
  const all = Buffer.concat([...parts, d, end, Buffer.from(comment)])
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.length) as ArrayBuffer
}
const want = (n: string) => n.endsWith('.csv')
const read = async (z: ArrayBuffer, maxBytes = 1e6) => (await unzip(z, { maxBytes, want })).map((e) => [e.name, new TextDecoder().decode(e.bytes)])

describe('unzip', () => {
  it('reads packed and stored files, in folders, and skips the rest', async () => {
    expect(await read(zip([['a/leases.csv', 'x,y\n'.repeat(5000)], ['units.csv', 'é', true], ['a/', ''], ['notes.pdf', 'no'], ['__MACOSX/units.csv', 'no']], 'a comment'))).toEqual([['a/leases.csv', 'x,y\n'.repeat(5000)], ['units.csv', 'é']])
  })
  it('refuses what is not a zip, is damaged, or unpacks to more than it says', async () => {
    await expect(read(new TextEncoder().encode('hello, not a zip at all, sorry').buffer as ArrayBuffer)).rejects.toThrow(/not a zip/)
    await expect(read(zip([['a.csv', 'x'.repeat(100_000), false, 10]]))).rejects.toThrow(/damaged/)
    await expect(read(zip([['a.csv', 'x'.repeat(2000)]]), 1000)).rejects.toThrow(/too large/)
  })
})
