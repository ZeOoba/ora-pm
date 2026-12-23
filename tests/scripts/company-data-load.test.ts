import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { requireLocalFolder, run } from '../../scripts/company-data/load'
import { monthEnd, paperFiles, PROPERTIES, tenantName, uid, upload } from '../fixtures/company-data'

let dir: string
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'company-data-')) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('loading on this computer', () => {
  it.each(['postgres://user:pw@db.example.supabase.co:5432/postgres', 'postgresql://localhost/x', 'https://example.supabase.co', '//server/share', '\\\\server\\share', 'user@db.example.com', 'host=db.example.com dbname=x', 'db.abc.supabase.co'])('refuses %s', (p) => {
    expect(() => requireLocalFolder(p, 'db')).toThrow(/must be a folder on this computer/)
  })
  it('refuses a folder inside this repository, and an option it does not know', async () => {
    expect(() => requireLocalFolder(join(__dirname, 'db'), 'db')).toThrow(/public repository/)
    await expect(run(['--files', dir, '--db', join(dir, 'x'), '--url', 'https://example.com'])).rejects.toThrow(/Unknown option --url/)
  })
  it('starts from the app’s own rows, compares, loads, and finds nothing the second time', async () => {
    const [papers, app, db] = ['papers', 'app', 'db'].map((n) => join(dir, n))
    mkdirSync(join(papers, 'north'), { recursive: true })
    mkdirSync(app)
    const all = paperFiles()
    const mine = { ...all, properties: all.properties.slice(0, 1), companies: all.companies.slice(0, 1), units: all.units.slice(0, 6), tenants: all.tenants.slice(0, 6), leases: all.leases.slice(0, 6) }
    for (const f of upload(mine)) writeFileSync(join(papers, 'north', f.name), f.text)
    writeFileSync(join(papers, 'north', 'north-totals.csv'), 'a,b\n1,2')
    writeFileSync(join(app, 'properties.json'), JSON.stringify([{ id: uid(2, 0), name: PROPERTIES[0].app, address: PROPERTIES[0].app, city: PROPERTIES[0].city, state: PROPERTIES[0].state, zip: PROPERTIES[0].zip, property_type: 'industrial' }]))
    writeFileSync(join(app, 'tenants.json'), JSON.stringify([{ id: uid(4, 0), name: tenantName(0).toUpperCase() }]))
    const said: string[] = []
    const args = ['--files', papers, '--db', db]
    const p = await run([...args, '--start-from', app], (s) => said.push(s))
    expect(p.records.filter((r) => r.kind === 'property' || r.kind === 'tenant').map((r) => r.status)).toEqual(['different', 'different', 'new', 'new', 'new', 'new', 'new'])
    expect(said.join('\n')).toMatch(/confidential names are NOT checked/)
    expect(said.join('\n')).toMatch(/Nothing was written/)
    await expect(run([...args, '--start-from', app])).rejects.toThrow(/already made/)
    said.length = 0
    await run([...args, '--fill-blanks', '--load', '--report', join(dir, 'report.json')], (s) => said.push(s))
    expect(said.join('\n')).toMatch(/Loaded: \d+ rows added/)
    expect(said.join('\n')).toMatch(/would write 0 rows/)
    // A lease now loaded, that a later file calls ended.
    const ended = mine.leases.map((l, i) => (i === 0 ? { ...l, end: monthEnd(-2), status: 'ended' } : l))
    writeFileSync(join(papers, 'north', 'leases.csv'), upload({ leases: ended })[0].text)
    said.length = 0
    await run(args, (x) => said.push(x))
    expect(said.join('\n')).toMatch(/Has this lease ended\?[^]*The tenant owes nothing on this lease\. Deposit held: [^]*Charged after that day: \$0\.00/)
  }, 90_000)
})
