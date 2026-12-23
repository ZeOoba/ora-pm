/// <reference types="node" />
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { main as run } from '../../scripts/rebuild/run'
import { main as score, readTrialBalance, scoreExplained, scoreFindings, scoreTrialBalances } from '../../scripts/rebuild/score'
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
  it('refuses another copy of the repository, one below another repository, and links hidden inside a data or output folder', async () => {
    const [mine, copy] = [join(dir, 'mine'), join(dir, 'copy')]
    for (const [root, url] of [[mine, 'https://user@git.example.test/Acme/Books.git'], [copy, 'git@git.example.test:acme/books']]) {
      mkdirSync(join(root, '.git'), { recursive: true }); mkdirSync(join(root, 'scripts/rebuild'), { recursive: true })
      writeFileSync(join(root, '.git/config'), `[remote "origin"]\n\turl = ${url}\n`)
    }
    const at = join(mine, 'scripts/rebuild')
    expect(() => requireOutsideRepository(join(copy, 'papers'), 'data', at)).toThrow(/inside this public repository/)
    mkdirSync(join(copy, 'inner/.git'), { recursive: true })
    expect(() => requireOutsideRepository(join(copy, 'inner/papers'), 'data', at)).toThrow(/inside this public repository/)
    expect(() => requireOutsideRepository(join(mine, '..papers'), 'data', at)).toThrow(/inside this public repository/)
    mkdirSync(join(dir, 'other/.git'), { recursive: true }); writeFileSync(join(dir, 'other/.git/config'), '[remote "origin"]\n\turl = git@git.example.test:acme/private-papers\n')
    expect(requireOutsideRepository(join(dir, 'other/papers'), 'data', at)).toBe(join(dir, 'other/papers'))

    const [data, out] = [join(dir, 'linked/data'), join(dir, 'linked/out')]
    for (const d of [data, out]) mkdirSync(d, { recursive: true })
    symlinkSync(join(ROOT, 'docs'), join(data, 'facts'))
    await expect(run(['rebuild', '--data', data, '--out', out])).rejects.toThrow(/facts folder .* inside this public repository/)
    rmSync(join(data, 'facts')); symlinkSync(join(ROOT, 'docs'), join(out, 'trial-balances'))
    await expect(run(['rebuild', '--data', data, '--out', out])).rejects.toThrow(/output folder .* inside this public repository/)
    await expect(run(['rebuild', '--data', dir, '--out', join(dir, '..out')])).rejects.toThrow(/must be separate/)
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

    const withGaps = score(['tb', '--rebuilt', join(s, 'rebuilt/trial-balances'), '--hidden', join(s, 'answers'), '--gaps', join(s, 'rebuilt/gaps.json')]).join('\n')
    expect(withGaps).toMatch(/not tied and not explained: 0 of 0/)
    expect(() => score(['tb', '--rebuilt', join(s, 'answers'), '--hidden', join(s, 'answers')])).toThrow(/folder of their own/)
    // A link inside the output folder, for one company or one file, must not carry results into the repository.
    for (const [name, to] of [['trial-balances/c0', 'docs'], ['coverage.md', 'docs/leaked.md']]) {
      const linked = join(s, `linked-${name.length}`)
      mkdirSync(join(linked, 'trial-balances'), { recursive: true }); symlinkSync(join(ROOT, to), join(linked, name))
      await expect(run(['rebuild', '--data', join(s, 'data'), '--out', linked])).rejects.toThrow(/inside this public repository|broken link/)
    }
    expect(readdirSync(join(ROOT, 'docs')).filter((f) => /\.csv$|leaked/.test(f))).toEqual([])
    expect(() => score(['tb', '--rebuilt', join(s, 'rebuilt/trial-balances'), '--hidden', s])).toThrow(/folder of their own/)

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

  it('says which files in the facts folder it did not read', async () => {
    const s = join(dir, 'odd')
    await run(['sample', '--out', s, '--seed', '5'])
    for (const f of ['late.JSON', 'notes.txt', '.DS_Store']) writeFileSync(join(s, 'data/facts', f), '{}')
    const out = join(s, 'rebuilt')
    await run(['rebuild', '--data', join(s, 'data'), '--out', out])
    const refused = JSON.parse(readFileSync(join(out, 'papers-refused.json'), 'utf8')) as { file: string }[]
    expect(refused.map((x) => x.file).sort()).toEqual(['late.JSON', 'notes.txt'])
  })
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
    // The month each refused file belongs to is not called complete.
    const p = JSON.parse(readFileSync(a, 'utf8')) as { company: string; period_start: string }
    const cov = JSON.parse(readFileSync(join(s, 'out/coverage.json'), 'utf8')) as { company: string; month: string; state: string }[]
    expect(cov.find((m) => m.company === p.company && m.month === p.period_start.slice(0, 7))!.state).toBe('incomplete')
    expect(readFileSync(join(s, 'out/coverage.md'), 'utf8')).toContain('## What to find or decide')
    for (const why of ['hash does not match', 'points outside the papers folder', 'not valid JSON']) expect(refused).toContain(why)
  }, 60_000)
})

describe('output pages', () => {
  it('prints what checked each balance beside it, and lists files known only by an address', async () => {
    const s = join(dir, 'proof')
    const { generateWorld } = await import('../../scripts/rebuild/generator')
    const { asReports } = await import('../../scripts/rebuild/reports')
    const { world, styles } = asReports(generateWorld(4), 4)
    expect([...styles.values()]).toContain('cash_report')
    mkdirSync(join(s, 'data/facts'), { recursive: true })
    writeFileSync(join(s, 'data/companies.json'), JSON.stringify(world.setup))
    for (const p of world.papers) writeFileSync(join(s, 'data/facts', `${p.id}.json`), JSON.stringify(p))
    const said = (await run(['rebuild', '--data', join(s, 'data'), '--out', join(s, 'out')])).join('\n')
    expect(said).toMatch(/Tied to the cent: \d+\. Tied to the dollar: [1-9]\d*\. Not proved: \d+/)
    expect(said).toMatch(/papers are known only by their address and were not hashed/)
    const c = [...styles].find(([, x]) => x === 'cash_report')![0]
    const tb = readFileSync(join(s, 'out/trial-balances', c, '2022-06.csv'), 'utf8')
    expect(tb.split('\n')[0]).toBe('Account,Debit,Credit,Proof')
    for (const l of tb.trim().split('\n').slice(1, -1)) expect(l).toMatch(/to the cent: |to the dollar: |NOT PROVED: /)
    expect(tb).toMatch(/TOTAL,.*accounts NOT PROVED/)
    expect(readTrialBalance(tb).size).toBeGreaterThan(5) // still a trial balance the scorer and the app can read
    expect((JSON.parse(readFileSync(join(s, 'out/controls.json'), 'utf8')) as unknown[]).length).toBeGreaterThan(0)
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
  it('keeps tied, explained and unexplained apart, and believes no wrong amount', () => {
    const m = (o: Record<string, number>) => new Map(Object.entries(o))
    const hidden = new Map([['a/2024-01', m({ bank: 90, repairs: 10, re: -100 })]])
    const books = new Map([['a/2024-01', m({ bank: 100, re: -100 })]])
    const say = (corrections: [string, number | null, string[]][], unplaced: number[] = []) => {
      const s = scoreExplained(books, hidden, [{ company: 'a', month: '2024-01', corrections: corrections.map(([account, amount_cents, gaps]) => ({ account, amount_cents, gaps })), unplaced: unplaced.map((amount_cents) => ({ amount_cents, gap: 'g' })) }])
      return s.toTheCent ? 'cent' : s.named ? 'named' : s.unexplained ? 'no' : 'tied'
    }
    expect(say([['Bank', -10, ['g']], ['Repairs', 10, ['g']]])).toBe('cent')
    expect(say([['Bank', -10, ['g']], ['Repairs', null, ['g']]])).toBe('named')
    expect(say([['Bank', -10, ['g']]], [10])).toBe('named') // the amount is cited, its account is not known
    expect(say([['Bank', -10, ['g']]])).toBe('no')
    expect(say([['Bank', -9, ['g']], ['Repairs', 10, ['g']]])).toBe('no') // a wrong amount
    expect(say([['Bank', -10, []], ['Repairs', 10, ['g']]])).toBe('no') // an amount with no paper
    expect(scoreExplained(hidden, hidden, []).tied).toBe(1)
  })
  it('never rounds up to 100%, names no company only the answers have, and refuses a month it would skip', () => {
    const at = join(dir, 'leak')
    const tb = (n: number) => `Account,Debit,Credit\nBank,${n}.00,\nRent,,${n}.00\n`
    const put = (d: string, c: string, f: string, text: string) => { mkdirSync(join(at, d, c), { recursive: true }); writeFileSync(join(at, d, c, f), text) }
    for (let y = 1000; y < 3001; y++) { put('r', 'a', `${y}-01.csv`, tb(1)); put('h', 'a', `${y}-01.csv`, tb(y === 2000 ? 2 : 1)) }
    put('h', 'secret-name', '2024-01.csv', tb(5))
    const args = ['tb', '--rebuilt', join(at, 'r'), '--hidden', join(at, 'h')]
    const text = score(args).join('\n')
    expect(text).toContain('2000 of 2001 months tied, 99.9% of balances right')
    expect(text).not.toMatch(/secret|100\.0%/)
    put('h', 'a', '2024-2.csv', tb(1))
    expect(() => score(args)).toThrow(/not named <YYYY-MM>\.csv/)
    writeFileSync(join(at, 'f.json'), '[]')
    expect(() => score(['findings', '--found', join(at, 'f.json'), '--hidden', join(at, 'h'), '--min-confidence', 'high'])).toThrow()
  }, 30_000)
  it('grades a month to the dollar only within the rounding stated, and only up to a limit', () => {
    const m = (n: number) => new Map([['a/2024-01', new Map([['x', n], ['y', -n]])]])
    const grade = (off: number, cents: number, claim = 'dollar') => { const r = scoreExplained(m(100_000 + off), m(100_000), [{ company: 'a', month: '2024-01', corrections: [], unplaced: [], grade: claim, rounding: ['x', 'y'].map((account) => ({ account, cents })) }]); return [r.tied, r.toTheDollar, r.unexplained, r.claimedWrongly] }
    expect(grade(40, 50)).toEqual([0, 1, 0, 0])
    expect(grade(40, 50, 'cent')).toEqual([0, 1, 0, 1]) // within a dollar is not to the cent
    expect(grade(60, 50)).toEqual([0, 0, 1, 1])
    expect(grade(90_000, 100_000)).toEqual([0, 0, 1, 1]) // a rebuild cannot excuse anything by claiming more rounding
  })
  it('reads an account in the stated gaps as it reads it in a trial balance, number and all', () => {
    const [mine, theirs] = ['', '.40'].map((c) => new Map([['x/2024-01', readTrialBalance(`Account,Debit,Credit\n1010 · Bank,100${c},\n4000 · Income:4010 · Rent,,100${c}\n`)]]))
    const rounding = [{ account: '1010 · Bank', cents: 50 }, { account: '4000 · Income:4010 · Rent', cents: 50 }]
    expect(scoreExplained(mine, theirs, [{ company: 'x', month: '2024-01', grade: 'dollar', rounding, corrections: [], unplaced: [] }])).toMatchObject({ toTheDollar: 1, claimedWrongly: 0 })
    const corrections = rounding.map((r, i) => ({ account: r.account, amount_cents: i ? -40 : 40, gaps: ['g'] }))
    expect(scoreExplained(mine, theirs, [{ company: 'x', month: '2024-01', grade: 'not_proved', corrections, unplaced: [] }])).toMatchObject({ toTheCent: 1, unexplained: 0 })
  })
  it('gives one hit per error, and counts the rest as false alarms', () => {
    const f = (id: string, detector: string, entries: string[], month = '2024-01') => ({ id, detector, company: 'a', month, entries, amount_cents: 5, confidence: 0.9 })
    const h = { detector: 'd', company: 'a', month: '2024-01', entries: ['1'], amount_cents: 5, also: ['trace'] }
    const s = scoreFindings([f('1', 'd', ['1']), f('2', 'd', ['1', '9']), f('3', 'd', ['7']), f('4', 'trace', []), f('5', 'other', ['8'])], [h, { ...h, entries: ['2'] }], [{ company: 'a', entries: ['7'], resembles: 'd' }])
    expect([s.hits, s.repeats, s.related, s.falseAlarms, s.lookAlikesFlagged, s.missed.length]).toEqual([1, 1, 1, 2, 1, 1])
  })
})
