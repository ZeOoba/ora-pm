/// <reference types="node" />
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { main as run } from '../../scripts/rebuild/run'
import { main as score, readTrialBalance, scoreFindings, scoreTrialBalances } from '../../scripts/rebuild/score'
import { requireOutsideRepository } from '../../scripts/rebuild/private-paths'

const ROOT = resolve(__dirname, '../..')
let dir: string
beforeAll(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'rebuild-'))) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('private folders stay out of the repository', () => {
  it('refuses this repository, folders not created yet, links into it and its other worktrees', () => {
    for (const p of [ROOT, join(ROOT, 'docs'), join(ROOT, 'not/yet/there')]) expect(() => requireOutsideRepository(p, 'data')).toThrow(/inside this public repository/)
    symlinkSync(join(ROOT, 'docs'), join(dir, 'link'))
    expect(() => requireOutsideRepository(join(dir, 'link', 'deeper'), 'data')).toThrow(/inside this public repository/)
    symlinkSync(join(ROOT, 'nowhere-yet'), join(dir, 'dangling'))
    expect(() => requireOutsideRepository(join(dir, 'dangling'), 'output')).toThrow(/broken link/)
    // Two checkouts that share one .git directory
    const [main, tree] = [join(dir, 'main'), join(dir, 'tree')]
    mkdirSync(join(main, '.git/worktrees/tree'), { recursive: true }); mkdirSync(join(main, 'scripts/rebuild'), { recursive: true }); mkdirSync(join(tree, 'data'), { recursive: true })
    writeFileSync(join(main, '.git/worktrees/tree/commondir'), '../..\n'); writeFileSync(join(tree, '.git'), `gitdir: ${join(main, '.git/worktrees/tree')}\n`)
    expect(() => requireOutsideRepository(join(tree, 'data'), 'data', join(main, 'scripts/rebuild'))).toThrow(/inside this public repository/)
    mkdirSync(join(dir, 'private/.git'), { recursive: true }) // someone else's repository is fine
    expect(requireOutsideRepository(join(dir, 'private/papers'), 'data', join(main, 'scripts/rebuild'))).toBe(join(dir, 'private/papers'))
  })
  it('applies to every folder of every command', async () => {
    const inside = join(ROOT, 'docs')
    await expect(run(['rebuild', '--data', inside, '--out', join(dir, 'o')])).rejects.toThrow(/data folder/)
    await expect(run(['rebuild', '--data', dir, '--out', inside])).rejects.toThrow(/output folder/)
    await expect(run(['detect', '--data', dir, '--out', `${dir}-o`, '--books', inside])).rejects.toThrow(/books folder|companies.json/)
    await expect(run(['rebuild', '--data', dir, '--out', join(dir, 'inner')])).rejects.toThrow(/must be separate/)
    await expect(run(['rebuild', '--data', dir])).rejects.toThrow(/--out is required/)
    expect(() => score(['tb', '--rebuilt', dir, '--hidden', inside])).toThrow(/hidden answers folder/)
  })
})

describe('from papers to a score', () => {
  it('rebuilds an invented portfolio, finds its errors, and prints scores without the answers', async () => {
    const s = join(dir, 'sample')
    await run(['sample', '--out', s, '--seed', '5'])
    const out = (await run(['rebuild', '--data', join(s, 'data'), '--out', join(s, 'rebuilt')])).join('\n')
    expect(out).toMatch(/0 refused/)
    for (const f of ['ledger.json', 'coverage.md', 'coverage.json', 'not-posted.json', 'conflicts.json', 'balance-checks.json']) expect(existsSync(join(s, 'rebuilt', f))).toBe(true)
    const tb = score(['tb', '--rebuilt', join(s, 'rebuilt/trial-balances'), '--hidden', join(s, 'answers')])
    expect(tb[0]).toMatch(/^company-months tied to the cent: (\d+) of \1 \(100\.0%\)$/)

    await run(['detect', '--data', join(s, 'data'), '--books', join(s, 'books'), '--out', join(s, 'found')])
    const found = score(['findings', '--found', join(s, 'found/findings.json'), '--hidden', join(s, 'answers')]).join('\n')
    expect(Number(/errors found: \d+ of \d+ \(([\d.]+)%/.exec(found)![1])).toBeGreaterThan(90)
    expect(found).not.toMatch(/\$|#|invoice/)

    // Break one hidden balance: only the count changes, and no hidden value or account appears.
    const c = readdirSync(join(s, 'answers')).find((x) => x.startsWith('c'))!
    const file = join(s, 'answers', c, '2022-03.csv')
    writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter((l) => !/^TOTAL/.test(l)).concat(['Secret Account,777.77,', 'Other Secret,,777.77']).join('\n'))
    const args = ['tb', '--rebuilt', join(s, 'rebuilt/trial-balances'), '--hidden', join(s, 'answers')]
    const hidden = score(args).join('\n')
    expect(hidden).not.toMatch(/777|secret|\$/i)
    expect(score([...args, '--reveal']).join('\n')).toMatch(/secret account: rebuilt 0\.00, closed 777\.77/)
    writeFileSync(file, 'Account,Debit,Credit\nSecret Account,12.x4,\n')
    try { score(args); expect.unreachable() } catch (err) { expect((err as Error).message).toMatch(/hidden trial balance number \d+ cannot be used: an amount cannot be read/); expect((err as Error).message).not.toMatch(/Secret|12\.x4/) }
  }, 60_000)

  it('refuses a paper whose file no longer matches its hash, and a document name that climbs out', async () => {
    const s = join(dir, 'sample2')
    await run(['sample', '--out', s, '--seed', '2'])
    const facts = readdirSync(join(s, 'data/facts'))
    const [a, b] = [facts[0], facts[1]].map((f) => join(s, 'data/facts', f))
    const doc = (JSON.parse(readFileSync(a, 'utf8')) as { document: string }).document
    mkdirSync(join(s, 'data/papers')); writeFileSync(join(s, 'data/papers', doc), 'not the same file')
    writeFileSync(b, readFileSync(b, 'utf8').replace(/"document": "[^"]+"/g, '"document": "../../../etc/passwd"'))
    cpSync(b, join(s, 'data/facts/broken.json')); writeFileSync(join(s, 'data/facts/broken.json'), '{')
    expect((await run(['rebuild', '--data', join(s, 'data'), '--out', join(s, 'out')]))[0]).toMatch(/3 refused/)
    const refused = readFileSync(join(s, 'out/papers-refused.json'), 'utf8')
    for (const why of ['hash does not match', 'points outside the papers folder', 'not valid JSON']) expect(refused).toContain(why)
  }, 60_000)
})

describe('scorer', () => {
  it('shares no code with the engine', () => {
    const src = readFileSync(join(ROOT, 'scripts/rebuild/score.ts'), 'utf8')
    expect([...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]).filter((x) => !x.startsWith('node:'))).toEqual(['./private-paths'])
    expect(readFileSync(join(ROOT, 'scripts/rebuild/private-paths.ts'), 'utf8')).not.toMatch(/server\/lib/)
  })
  it('counts an account either side lacks as wrong, and a missing month as not tied', () => {
    const m = (o: Record<string, number>) => new Map(Object.entries(o))
    const s = scoreTrialBalances(new Map([['a/2024-01', m({ x: 1, y: -1 })], ['a/2024-02', m({ x: 2, z: -2 })]]), new Map([['a/2024-01', m({ x: 1, y: -1 })], ['a/2024-02', m({ x: 2, y: -2 })], ['a/2024-03', m({ x: 3, y: -3 })]]))
    expect([s.months, s.tied, s.missing, s.accounts, s.accountsRight]).toEqual([3, 1, 1, 7, 3])
    expect(readTrialBalance('Account,Debit,Credit\n4010 · Rent,,5.00\nBank,5.00,\nTOTAL,5.00,5.00').get('rent')).toBe(-500)
    expect(() => readTrialBalance('Account,Debit,Credit\nBank,5.00,')).toThrow(/does not balance/)
  })
  it('gives one hit per error, and counts the rest as false alarms', () => {
    const f = (id: string, detector: string, entries: string[], month = '2024-01') => ({ id, detector, company: 'a', month, entries, amount_cents: 5, confidence: 0.9 })
    const h = { detector: 'd', company: 'a', month: '2024-01', entries: ['1'], amount_cents: 5, also: ['trace'] }
    const s = scoreFindings([f('1', 'd', ['1']), f('2', 'd', ['1', '9']), f('3', 'd', ['7']), f('4', 'trace', []), f('5', 'other', ['8'])], [h, { ...h, entries: ['2'] }], [{ company: 'a', entries: ['7'], resembles: 'd' }])
    expect([s.hits, s.repeats, s.related, s.falseAlarms, s.lookAlikesFlagged, s.missed.length]).toEqual([1, 1, 1, 2, 1, 1])
  })
})
