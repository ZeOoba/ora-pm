// scripts/check-shared-contract.mjs is ora-pm's side of the ORA shared cross-repo contract (owner: ora-skills).
// A check that returned 0 from a failure path would let an unstamped edit, a schema violation or a drifted copy
// through, so each failure path is pinned to a non-zero exit. Tests use temp copies; the committed files are never touched.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONTRACT_REL,
  EXAMPLE_REL,
  SCHEMA_REL,
  SHARED_FILES,
  STAMP_REL,
  checkParity,
  checkSelf,
  contractHash,
  main,
  validate,
  findDuplicateKey,
} from '../../scripts/check-shared-contract.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
let dir: string

function seed(into: string): void {
  for (const rel of SHARED_FILES) {
    mkdirSync(dirname(join(into, rel)), { recursive: true })
    copyFileSync(join(REPO, rel), join(into, rel))
  }
}

function restamp(into: string, text: string): void {
  writeFileSync(join(into, CONTRACT_REL), text, 'utf-8')
  writeFileSync(join(into, STAMP_REL), `${contractHash(Buffer.from(text))}  ${CONTRACT_REL}\n`, 'utf-8')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-shared-contract-'))
  seed(dir)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('committed contract in this repo', () => {
  it('passes the check', () => {
    expect(main([], REPO)).toBe(0)
  })

  it('carries only the public-safe example crosswalk (no real-data shape)', () => {
    const text = readFileSync(join(REPO, EXAMPLE_REL), 'utf-8')
    expect(text).toContain('"_example": true')
    expect(text).not.toMatch(/\d+\s+[A-Z][a-z]+ (St|Rd|Ave|Dr|Way|Blvd)\b/)
  })
})

describe('drift paths fail', () => {
  it('a contract edited without a restamp fails', () => {
    const c = JSON.parse(readFileSync(join(dir, CONTRACT_REL), 'utf-8'))
    c.contract_version = '9.9.9'
    writeFileSync(join(dir, CONTRACT_REL), JSON.stringify(c, null, 2) + '\n', 'utf-8')
    expect(checkSelf(dir).some((e) => e.includes('stamp mismatch'))).toBe(true)
    expect(main([], dir)).toBe(1)
  })

  it('a restamped edit that breaks the schema fails', () => {
    const c = JSON.parse(readFileSync(join(dir, CONTRACT_REL), 'utf-8'))
    c.governors.mirror_only = false
    c.surprise = 1
    restamp(dir, JSON.stringify(c, null, 2) + '\n')
    const errs = checkSelf(dir)
    expect(errs.some((e) => e.includes('mirror_only'))).toBe(true)
    expect(errs.some((e) => e.includes("unexpected key 'surprise'"))).toBe(true)
    expect(main([], dir)).toBe(1)
  })

  it('a deliberate version mismatch against another copy fails parity', () => {
    const other = mkdtempSync(join(tmpdir(), 'pm-shared-contract-other-'))
    try {
      seed(other)
      const c = JSON.parse(readFileSync(join(other, CONTRACT_REL), 'utf-8'))
      c.contract_version = '1.0.1'
      restamp(other, JSON.stringify(c, null, 2) + '\n')
      expect(checkParity(dir, other).some((e) => e.includes(CONTRACT_REL))).toBe(true)
      expect(main(['--against', other], dir)).toBe(1)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('an identical copy passes, even with CRLF line endings', () => {
    const other = mkdtempSync(join(tmpdir(), 'pm-shared-contract-other-'))
    try {
      seed(other)
      const p = join(other, CONTRACT_REL)
      writeFileSync(p, readFileSync(p, 'utf-8').replace(/\n/g, '\r\n'), 'utf-8')
      expect(checkParity(dir, other)).toEqual([])
      expect(checkSelf(other)).toEqual([])
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('a missing file fails closed', () => {
    rmSync(join(dir, SCHEMA_REL))
    expect(main([], dir)).toBe(1)
  })

  it('a duplicate object key fails even when the stamp is refreshed', () => {
    const p = join(dir, CONTRACT_REL)
    const before = readFileSync(p, 'utf-8')
    const text = before.replace('"dscr_floor": 1.25,', '"dscr_floor": 9,\n    "dscr_floor": 1.25,')
    expect(text).not.toBe(before)
    writeFileSync(p, text, 'utf-8')
    writeFileSync(join(dir, STAMP_REL), `${contractHash(Buffer.from(text))}  ${CONTRACT_REL}\n`, 'utf-8')
    expect(checkSelf(dir).join(' ')).toContain('duplicate object key')
    expect(main([], dir)).toBe(1)
  })

  it.each([
    ['no duplicates', '{"a":1,"b":{"a":2},"c":[{"a":3},{"a":4}]}', null],
    ['top-level duplicate', '{"a":1,"a":2}', 'a'],
    ['nested duplicate', '{"o":{"k":1,"k":2}}', 'k'],
    ['duplicate via escape', '{"a":1,"\\u0061":2}', 'a'],
    ['same key in sibling arrays is fine', '{"x":[{"k":1}],"y":[{"k":1}]}', null],
    ['a string value equal to a key is fine', '{"a":"a","b":"a"}', null],
    ['braces inside strings are ignored', '{"a":"{\\"a\\":1,\\"a\\":2}"}', null],
  ])('findDuplicateKey: %s', (_n, text, want) => {
    expect(findDuplicateKey(text)).toBe(want)
  })

  it('invalid UTF-8 in the contract fails instead of being silently repaired', () => {
    const p = join(dir, CONTRACT_REL)
    const raw = readFileSync(p)
    writeFileSync(p, Buffer.concat([raw.subarray(0, 20), Buffer.from([0xff, 0xfe]), raw.subarray(20)]))
    expect(checkSelf(dir).length).toBeGreaterThan(0)
    expect(main([], dir)).toBe(1)
  })

  it('a contract saved with a UTF-8 BOM fails, as it does in the Python owner check', () => {
    const p = join(dir, CONTRACT_REL)
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(p)])
    writeFileSync(p, withBom)
    writeFileSync(join(dir, STAMP_REL), `${contractHash(withBom)}  ${CONTRACT_REL}\n`, 'utf-8')
    expect(checkSelf(dir).length).toBeGreaterThan(0)
    expect(main([], dir)).toBe(1)
  })

  it('an unknown flag is a usage error', () => {
    expect(main(['--wat'], dir)).toBe(2)
  })
})

// The SAME table is embedded in ora-skills (tools/test_contract_sync.py) and oxford-command-center
// (tests/unit/check-shared-contract.test.ts). The three validators must agree on every row.
const PARITY_CASES: Array<[string, string, string, boolean]> = [
  ['semver ok', String.raw`{"type":"string","pattern":"^\\d+\\.\\d+\\.\\d+$"}`, String.raw`"1.0.0"`, true],
  ['semver trailing newline', String.raw`{"type":"string","pattern":"^\\d+\\.\\d+\\.\\d+$"}`, String.raw`"1.0.1\n"`, false],
  ['semver non-ascii digits', String.raw`{"type":"string","pattern":"^\\d+\\.\\d+\\.\\d+$"}`, String.raw`"١.٠.٠"`, false],
  ['state ok', String.raw`{"type":"string","pattern":"^[A-Z]{2}$"}`, String.raw`"OH"`, true],
  ['state trailing newline', String.raw`{"type":"string","pattern":"^[A-Z]{2}$"}`, String.raw`"OH\n"`, false],
  ['inherited-name extra key', '{"type":"object","additionalProperties":false,"properties":{"a":{"type":"integer"}}}', '{"constructor":1}', false],
  ['inherited-name required', '{"type":"object","required":["toString"]}', '{}', false],
  ['integer 1.0', '{"type":"integer"}', '1.0', true],
  ['integer 1.5', '{"type":"integer"}', '1.5', false],
  ['integer bool', '{"type":"integer"}', 'true', false],
  ['unique 1 vs 1.0', '{"type":"array","uniqueItems":true}', '[1,1.0]', false],
  ['unique key order', '{"type":"array","uniqueItems":true}', '[{"a":1,"b":2},{"b":2,"a":1}]', false],
  ['enum true vs 1', '{"enum":[1]}', 'true', false],
  ['enum match', '{"enum":["x","y"]}', '"y"', true],
  ['const bool', '{"const":true}', 'true', true],
  ['minLength emoji (UTF-16 units)', '{"type":"string","minLength":2}', String.raw`"😀"`, true],
  ['minimum', '{"type":"number","minimum":1}', '0.5', false],
  ['maximum', '{"type":"number","maximum":3}', '3', true],
]

describe('validator parity table (shared with ora-skills and oxford-command-center)', () => {
  it.each(PARITY_CASES)('%s', (_name, schema, value, expected) => {
    expect(validate(JSON.parse(value), JSON.parse(schema)).length === 0).toBe(expected)
  })

  it('JSON.parse rejects non-finite numbers, as the Python side does explicitly', () => {
    for (const t of ['NaN', 'Infinity', '-Infinity']) expect(() => JSON.parse(t)).toThrow()
  })
})

describe('validate (schema subset)', () => {
  it('enforces type, required, additionalProperties, enum and uniqueItems', () => {
    const s = {
      type: 'object',
      required: ['a'],
      additionalProperties: false,
      properties: { a: { type: 'integer', minimum: 1 }, b: { type: 'array', uniqueItems: true, items: { enum: ['x', 'y'] } } },
    }
    expect(validate({ a: 2, b: ['x'] }, s)).toEqual([])
    expect(validate({ a: 0 }, s)).toHaveLength(1)
    expect(validate({}, s)).toHaveLength(1)
    expect(validate({ a: 1, c: 1 }, s)).toHaveLength(1)
    expect(validate({ a: 1, b: ['x', 'x'] }, s)).toHaveLength(1)
    expect(validate({ a: 1, b: ['z'] }, s)).toHaveLength(1)
  })
})
