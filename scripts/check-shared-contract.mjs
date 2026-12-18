#!/usr/bin/env node
// Drift gate for the ORA shared cross-repo contract v1 (owner: ora-skills, tools/contract_sync.py).
//
// ora-pm consumes the contract's VERSION and its crosswalk SHAPE, not the market clusters, so its check is
// the self-consistency half only (no network, no private data, no npm dependencies, Node built-ins only):
//   1. contracts/ora-shared.contract.json validates against contracts/ora-shared.contract.schema.json;
//   2. contracts/ora-shared.contract.sha256 matches the LF-normalised contract bytes, so an edit to this copy
//      without the owner's restamp fails (the contract_version bump is enforced only in ora-skills, where the
//      history is: `contract_sync.py check --base`; a consumer that restamps its own copy is caught by --against);
//   3. optionally (--against <repo-dir>, repeatable) the four shared files are byte-identical to another repo's copy.
// Edit the contract only in ora-skills (tools/contract_sync.py build + sync-to). The file holds no tenant data,
// no property ids and no deal terms: real ids stay under ~/.ora-private/contract/ and are never committed.
//
// Usage: node scripts/check-shared-contract.mjs [--against <repo-dir> ...]
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONTRACT_REL = 'contracts/ora-shared.contract.json'
export const SCHEMA_REL = 'contracts/ora-shared.contract.schema.json'
export const STAMP_REL = 'contracts/ora-shared.contract.sha256'
export const EXAMPLE_REL = 'contracts/crosswalk.example.json'
export const SHARED_FILES = [CONTRACT_REL, SCHEMA_REL, STAMP_REL, EXAMPLE_REL]

export function normalizedBytes(raw) {
  return Buffer.from(raw.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
}

export function contractHash(raw) {
  return createHash('sha256').update(normalizedBytes(raw)).digest('hex')
}

const TYPES = {
  object: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  string: (v) => typeof v === 'string',
  boolean: (v) => typeof v === 'boolean',
  number: (v) => typeof v === 'number',
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

/** Key-order-independent JSON, so const / enum / uniqueItems compare the same way contract_sync.py does. */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  if (typeof v === 'object' && v !== null) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}

/** The JSON-Schema subset tools/contract_sync.py and the Brain's check also implement (JS semantics are the reference). */
export function validate(value, schema, path = '$') {
  if (schema.type && !TYPES[schema.type]?.(value)) {
    return [`${path}: expected ${schema.type}, got ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`]
  }
  const errs = []
  if (has(schema, 'const') && canon(value) !== canon(schema.const)) {
    errs.push(`${path}: must equal ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`)
  }
  if (schema.enum && !schema.enum.some((e) => canon(e) === canon(value))) {
    errs.push(`${path}: ${JSON.stringify(value)} not in ${JSON.stringify(schema.enum)}`)
  }
  if (typeof value === 'string') {
    if (value.length < (schema.minLength ?? 0)) errs.push(`${path}: shorter than ${schema.minLength}`)
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`)
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${path}: ${value} < minimum ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${path}: ${value} > maximum ${schema.maximum}`)
  }
  if (TYPES.object(value)) {
    const props = schema.properties ?? {}
    for (const req of schema.required ?? []) if (!has(value, req)) errs.push(`${path}: missing required '${req}'`)
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) if (!has(props, k)) errs.push(`${path}: unexpected key '${k}'`)
    }
    for (const [k, sub] of Object.entries(props)) if (has(value, k)) errs.push(...validate(value[k], sub, `${path}.${k}`))
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0)) errs.push(`${path}: fewer than ${schema.minItems} items`)
    if (schema.uniqueItems && new Set(value.map(canon)).size !== value.length) errs.push(`${path}: items are not unique`)
    if (schema.items) value.forEach((item, i) => errs.push(...validate(item, schema.items, `${path}[${i}]`)))
  }
  return errs
}

/**
 * First object key that repeats inside one object, or null. A duplicate resolves last-wins in every parser, so the
 * bytes a person reads could differ from the value a checker sees; the checkers refuse the file instead.
 * Call only on text JSON.parse already accepted. Keys are compared decoded, like Python's object_pairs_hook.
 */
export function findDuplicateKey(text) {
  const stack = [] // a Set is an object's keys so far; null is an array
  let expectKey = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const top = stack[stack.length - 1]
      if (expectKey && top) {
        const key = JSON.parse(text.slice(i, j + 1))
        if (top.has(key)) return key
        top.add(key)
        expectKey = false
      }
      i = j
    } else if (c === '{') {
      stack.push(new Set())
      expectKey = true
    } else if (c === '[') {
      stack.push(null)
      expectKey = false
    } else if (c === '}' || c === ']') {
      stack.pop()
      expectKey = false
    } else if (c === ',') {
      expectKey = stack[stack.length - 1] instanceof Set
    } else if (c === ':') {
      expectKey = false
    }
  }
  return null
}

export function checkSelf(root) {
  const errs = []
  for (const rel of [CONTRACT_REL, SCHEMA_REL, STAMP_REL]) if (!existsSync(join(root, rel))) errs.push(`missing ${rel}`)
  if (errs.length) return errs
  const raw = readFileSync(join(root, CONTRACT_REL))
  let contract
  let schema
  try {
    // fatal: invalid UTF-8 must fail like Python's strict decode, not silently become U+FFFD.
    // ignoreBOM: true keeps a leading BOM in the text, so JSON.parse rejects it exactly as Python does.
    const contractText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
    const schemaText = readFileSync(join(root, SCHEMA_REL), 'utf-8')
    contract = JSON.parse(contractText)
    schema = JSON.parse(schemaText)
    for (const [rel, text] of [[CONTRACT_REL, contractText], [SCHEMA_REL, schemaText]]) {
      const dup = findDuplicateKey(text)
      if (dup !== null) errs.push(`${rel}: duplicate object key ${JSON.stringify(dup)}`)
    }
  } catch (e) {
    return [`contract or schema is not valid JSON: ${e.message}`]
  }
  errs.push(...validate(contract, schema))
  const want = readFileSync(join(root, STAMP_REL), 'utf-8').trim().split(/\s+/)[0] ?? ''
  const got = contractHash(raw)
  if (want !== got) {
    errs.push(
      `stamp mismatch: ${STAMP_REL} says ${want.slice(0, 12) || '(empty)'}, contract hashes to ${got.slice(0, 12)} ` +
        '-- the contract changed without `contract_sync.py stamp` in ora-skills (the version bump is enforced there)',
    )
  }
  return errs
}

export function checkParity(root, other) {
  const errs = []
  for (const rel of SHARED_FILES) {
    const a = join(root, rel)
    const b = join(other, rel)
    if (!existsSync(b)) errs.push(`${other}: missing ${rel}`)
    else if (!existsSync(a)) errs.push(`${root}: missing ${rel}`)
    else if (!normalizedBytes(readFileSync(a)).equals(normalizedBytes(readFileSync(b)))) errs.push(`${other}: ${rel} differs from this repo's copy`)
  }
  return errs
}

export function main(argv = process.argv.slice(2), root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const against = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--against' && argv[i + 1]) against.push(argv[++i])
    else {
      console.error('usage: check-shared-contract.mjs [--against <repo-dir> ...]')
      return 2
    }
  }
  const errs = checkSelf(root)
  if (errs.length === 0) for (const other of against) errs.push(...checkParity(root, other))
  for (const e of errs) console.error(`[check-shared-contract] FAIL: ${e}`)
  if (errs.length) return 1
  console.log(`[check-shared-contract] OK (${against.length} copy comparison(s))`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main())
