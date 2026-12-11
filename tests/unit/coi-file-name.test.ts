// tests/unit/coi-file-name.test.ts
//
// OI-083 nit (REFUTE of #127, C8): the portal uploaded COIs under the raw file
// name, but POST /api/portal/insurance only accepts names in COI_FILE_NAME's
// alphabet. A name like `coi?.pdf` uploaded to Storage, then the save was
// refused (400), leaving an orphaned object. The portal now uploads under
// toSafeCoiFileName(file.name), which always passes the same rule the route
// enforces.
import { describe, it, expect } from 'vitest'
import { COI_FILE_NAME, isSafeCoiFileName, toSafeCoiFileName } from '../../server/lib/coi-file-name'

describe('toSafeCoiFileName', () => {
  it.each([
    'coi.pdf',
    'COI 2026 (final).pdf',
    'coi_v2-signed.PDF',
    "acme's coi & umbrella; v1+2=3 @$ ok!.pdf",
    '...',
    '.....',
    `${'b'.repeat(251)}.pdf`,
  ])('leaves an already-safe name %j unchanged', (name) => {
    expect(isSafeCoiFileName(name)).toBe(true)
    expect(toSafeCoiFileName(name)).toBe(name)
  })

  it.each([
    ['coi?.pdf', 'coi_.pdf'],
    ['coi#1.pdf', 'coi_1.pdf'],
    ['100%.pdf', '100_.pdf'],
    ['a/b.pdf', 'a_b.pdf'],
    ['a\\b.pdf', 'a_b.pdf'],
    ['Certificado de seguro – año.pdf', 'Certificado de seguro _ a_o.pdf'],
    ['保险.pdf', '__.pdf'],
    ['coi 😀.pdf', 'coi _.pdf'],
    ['coi\u0000.pdf', 'coi_.pdf'],
  ])('replaces each disallowed character in %j', (name, expected) => {
    expect(toSafeCoiFileName(name)).toBe(expected)
  })

  it.each(['', '.', '..', '?', '..?', `${'.'.repeat(300)}${'a'.repeat(20)}`, `${'.'.repeat(300)}?`])(
    'never turns an unsafe name into an empty or dots-only one (%j)', (name) => {
      const out = toSafeCoiFileName(name)
      expect(isSafeCoiFileName(out)).toBe(true)
      expect(out).not.toMatch(/^\.*$/)
    })

  it('truncates an over-long name to 255 characters, keeping the extension', () => {
    const out = toSafeCoiFileName(`${'a'.repeat(400)}.pdf`)
    expect(out).toHaveLength(255)
    expect(out.endsWith('.pdf')).toBe(true)
    expect(isSafeCoiFileName(out)).toBe(true)
  })

  it('always produces a name the route accepts, for arbitrary input', () => {
    let seed = 0x5eed
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
    const pool = ['a', 'Z', '0', ' ', '.', '?', '#', '%', '/', '\\', '\u0000', 'é', '–', '保', '😀', '\uD800', '..', '\n', '*', "'"]
    for (let i = 0; i < 5000; i++) {
      const len = next() % 300
      let name = ''
      for (let j = 0; j < len; j++) name += pool[next() % pool.length]
      const out = toSafeCoiFileName(name)
      expect(isSafeCoiFileName(out), JSON.stringify(name)).toBe(true)
      expect(toSafeCoiFileName(out), JSON.stringify(name)).toBe(out) // idempotent
    }
  })

  it('isSafeCoiFileName is exactly COI_FILE_NAME minus the . and .. names', () => {
    expect(COI_FILE_NAME.test('.')).toBe(true)
    expect(isSafeCoiFileName('.')).toBe(false)
    expect(isSafeCoiFileName('..')).toBe(false)
    expect(isSafeCoiFileName('a?b')).toBe(false)
  })
})
