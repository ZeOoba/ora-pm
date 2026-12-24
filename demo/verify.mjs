// npm run demo:verify: serves demo/dist under a content policy at least as strict as the host's and clicks through it.
// Needs Playwright with Chromium (preinstalled in the cloud container; not a dependency of the app).
// Usage: node demo/verify.mjs [screenshot folder]
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const dist = join(dirname(fileURLToPath(import.meta.url)), 'dist')
const shots = process.argv[2]
if (shots) mkdirSync(shots, { recursive: true })

// No fetch, workers, frames, eval or outside hosts. `sandbox` without allow-same-origin gives the page an opaque origin.
const policy = (wasm) => ["default-src 'none'", `script-src 'self' 'unsafe-inline'${wasm ? " 'wasm-unsafe-eval'" : ''}`, "style-src 'unsafe-inline'", 'font-src data:', 'img-src data: blob:', "connect-src 'none'"].join('; ')
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  const [, mode, file = ''] = url.pathname.split('/')
  const name = file || 'index.html'
  try {
    // The cover page is not part of this build; a stand-in shows that the link back to it works.
    const body = name === 'index.html' ? '<!doctype html><title>Cover</title><h1>Cover page</h1><a href="trial.html">Open the trial</a>' : readFileSync(join(dist, name))
    const csp = policy(mode !== 'nowasm') + (mode === 'sandbox' ? '; sandbox allow-scripts allow-forms' : '')
    res.writeHead(200, { 'Content-Type': `${name.endsWith('.js') ? 'text/javascript' : 'text/html'}; charset=utf-8`, 'Content-Security-Policy': csp })
    res.end(body)
  } catch { res.writeHead(404).end() }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch()
const problems = []
const unbuilt = new Set()

async function open(mode, width) {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 780 : 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const where = () => `${mode} ${width}px`
  page.on('console', (m) => { if (m.type() === 'error' || (m.type() === 'warning' && process.env.WARN)) problems.push(`${where()} console ${m.type()}: ${m.text().slice(0, 300)}`) })
  page.on('pageerror', (e) => problems.push(`${where()} page error: ${e.message.slice(0, 300)}`))
  page.on('request', (r) => { if (!r.url().startsWith(base) && !/^(data|blob):/.test(r.url())) problems.push(`${where()} outside request: ${r.url()}`) })
  // The host's save dialog, as the page sees it: window.claude.use('downloads').
  await page.addInitScript(() => { window.saved = []; window.claude = { use: async (n) => (n === 'downloads' ? { save: async ({ filename, data }) => { window.saved.push([filename, data.size]) } } : null) } })
  const t = Date.now()
  await page.goto(`${base}/${mode}/trial.html`)
  return { page, context, started: async () => { await page.getByRole('note').waitFor({ timeout: 60_000 }); console.log(`${where()}: ready in ${((Date.now() - t) / 1000).toFixed(1)} s`) } }
}

const settle = async (page) => {
  await page.waitForTimeout(150)
  await page.waitForFunction(() => !document.querySelector('.animate-pulse, [aria-busy=true]') && !/Loading…/.test(document.querySelector('main')?.textContent ?? ''), null, { timeout: 15_000 })
    .catch(() => problems.push('a page never finished loading'))
}

async function walk(mode, width) {
  const { page, context, started } = await open(mode, width)
  await started()
  await settle(page)
  const phone = width < 768
  const nav = () => page.getByRole(phone ? 'dialog' : 'complementary')
  const menu = async () => { if (phone) await page.getByRole('button', { name: 'Open navigation' }).click() }
  await menu()
  const paths = await nav().locator('nav a').evaluateAll((as) => as.map((a) => a.getAttribute('href')))
  if (phone) await page.keyboard.press('Escape')
  if (paths.length < 25) problems.push(`${mode} ${width}px: only ${paths.length} pages in the navigation`)
  for (const path of paths) {
    await menu()
    await nav().locator(`nav a[href="${path}"]`).click()
    await settle(page)
    if (phone) await page.getByRole('dialog').waitFor({ state: 'detached' })
    const s = await page.evaluate(() => ({
      text: document.querySelector('main')?.innerText ?? '', label: document.querySelector('.trial-bar')?.getBoundingClientRect().top,
      wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }))
    if (/Something went wrong|Failed to|Couldn.t load|Unexpected Application Error/i.test(s.text)) problems.push(`${width}px ${path}: shows an error: ${s.text.match(/.{0,60}(Something went wrong|Failed to|Couldn.t load|Unexpected Application Error).{0,80}/i)?.[0]}`)
    if (!s.text.trim()) problems.push(`${width}px ${path}: blank`)
    else if (s.text.trim().length < 20) problems.push(`${width}px ${path}: heading only`)
    if (/Not built yet/.test(s.text)) unbuilt.add(path)
    if (s.label !== 0) problems.push(`${width}px ${path}: the sample label is not at the top`)
    if (s.wide > 0) problems.push(`${width}px ${path}: page scrolls sideways by ${s.wide}px`)
    if (shots && mode === 'page') await page.screenshot({ path: join(shots, `${width}-${path === '/' ? 'today' : path.slice(1).replaceAll('/', '-')}.png`) })
  }
  console.log(`${mode} ${width}px: ${paths.length} pages`)
  return { page, context, menu, nav }
}

// Every page at both widths, then a real entry: record a payment, see it in the list, reset, see it gone.
for (const width of [1280, 375]) {
  const { page, context, menu, nav } = await walk('page', width)
  const go = async (path) => { await menu(); await nav().locator(`nav a[href="${path}"]`).click(); await settle(page) }
  const main = page.getByRole('main')
  const picture = async (name) => { if (shots) await page.screenshot({ path: join(shots, `${width}-${name}.png`) }) }
  const expect = async (what, locator) => { await locator.first().waitFor({ timeout: 10_000 }).catch(() => problems.push(`${width}px: expected ${what}`)) }

  // Detail pages behind the lists.
  for (const [path, row, sees] of [['/properties', 'Sample Maple Business Park', 'Suite'], ['/tenants', 'Pretend Motor Repair', 'motors@example.com'], ['/leases', 'Imaginary Gear Company', 'Sample Maple Business Park']]) {
    await go(path)
    await main.getByText(row, { exact: true }).first().click()
    await settle(page)
    await expect(`${sees} on ${row}`, main.getByText(sees))
    await picture(`detail-${path.slice(1)}`)
  }
  await go('/reports')
  for (const name of ['Cash Flow', 'Income Statement', 'Delinquency']) {
    await go('/reports'); await main.getByText(name, { exact: true }).click(); await settle(page)
    await picture(`report-${name.toLowerCase().replace(' ', '-')}`)
  }
  await go('/books/chart-of-accounts')
  await main.getByRole('combobox').first().selectOption({ label: await main.locator('option', { hasText: 'Sample Maple' }).first().innerText() })
  await expect('the chart of accounts', main.getByText('Accounts Receivable'))
  await picture('chart-of-accounts')

  // A real entry: record a payment, find it in the list, then post it to the ledger.
  await go('/payments')
  await page.getByRole('button', { name: /record payment/i }).click()
  const form = page.locator('form')
  await form.locator('select').first().selectOption({ label: 'Hypothetical Crate and Pallet · Sample Maple Business Park · D' })
  await form.getByLabel(/amount/i).fill('1234.56')
  await picture('record-payment')
  await form.getByRole('button', { name: /record|save/i }).click()
  await expect('the new payment in the list', main.getByText('$1,234.56'))
  await picture('payment-recorded')
  await go('/books/ar-posting')
  await page.locator('#ar-entity').selectOption({ label: 'Sample Maple Holdings LLC (accrual)' })
  await main.getByRole('button', { name: 'Preview' }).click()
  await expect('the payment in the AR preview', main.getByText(/1,234\.56/))
  await main.getByRole('button', { name: /^Post/ }).click()
  await expect('confirmation of the posting', page.getByText('Posted 1 item'))
  await picture('ar-posted')

  // Approve the bill that waits, then try to leave: the page warns before entries are lost.
  await go('/books/bills')
  await main.getByRole('button', { name: 'Needs approval' }).first().click()
  await main.getByText('PP-5521').first().waitFor()
  await main.getByRole('button', { name: 'Placeholder Plumbing' }).first().click()
  await main.getByRole('button', { name: /^Approve/ }).click()
  await expect('the approved bill', main.getByText('Approved by'))
  await picture('bill-approved')
  await page.getByRole('note').getByRole('link', { name: 'Start page' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Stay' }).click()
  await page.getByRole('dialog').waitFor({ state: 'detached' })

  // Last month's close, start to finish. Maple: import the sample statement, settle every line, reconcile, answer, sign.
  // On a phone a "Saved" message can lie over a button. It leaves after a few seconds, unless the pointer rests on it.
  const press = async (name, root = main) => {
    const button = root.getByRole('button', { name }).first()
    await button.click({ timeout: 3_000 }).catch(async () => {
      await page.mouse.move(0, 0)
      // All of them: with two up, the second lies over the button after the first has gone.
      await page.waitForFunction(() => !document.querySelector('[data-sonner-toast]'), null, { timeout: 15_000 }).catch(() => {})
      await button.click()
    })
  }
  const show = (locator) => locator.first().evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const lastMonth = await page.evaluate(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth() - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) })
  // Both companies' close pages are opened first and again right after the fixes, so an old result would be caught.
  await go('/books/close')
  await press('Sample Copper Works LLC')
  await expect('the QuickBooks difference', main.getByText('1 item left before this can be signed.'))
  await press('All companies')
  await press('Sample Maple Holdings LLC')
  await expect('warnings that wait for the bank', main.getByText('Finish "Bank reconciled" first.', { exact: false }).nth(1))
  if (await main.getByLabel(/say why/).count() !== 1) problems.push(`${width}px: Maple should ask for one reason while the bank check is open`)
  await picture('close-waiting')
  await main.getByRole('link', { name: 'Open Bank matching' }).click()
  await expect('the missing statement', main.getByText(`The ${lastMonth} statement is not imported yet`))
  await show(main.getByText(/statement is not imported yet/))
  await picture('bank-no-statement')
  await press('Use this statement')
  await press(/^Import 9 lines/)
  const applyCertain = async () => { await press('Look them over'); await press(/^(Match|Apply)/); await expect('the matches applied', page.getByText(/\d matched/)) }
  await applyCertain()
  await picture('bank-to-settle')
  const settled = (n) => expect(`${n} lines left to settle`, main.getByText(new RegExp(`^${n} lines? for you to settle`)))
  await settled(6)
  await press('Yes, post this deposit'); await settled(5) // three checks in one deposit: always a person's click
  await press('Review and post'); await press('Post'); await settled(4) // the loan, by its saved split
  await press('Post it to an account')
  await main.getByLabel('Account 1').selectOption({ label: '5200 Repairs and Maintenance' })
  await press('Post'); await settled(3)
  await press('Yes, post this deposit'); await settled(2) // one of two equal wires; the other is then certain, and stays here
  await picture('bank-second-wire')
  await press('Yes, post this deposit'); await settled(1)
  await press('Review and post'); await press('Post')
  await expect('every bank line matched', main.getByText('Every bank line is matched'))
  await main.getByRole('tab', { name: 'Reconcile' }).click()
  await expect('the statement to agree', main.getByText('Everything agrees to the cent.'))
  await expect('the payee of an uncleared check', main.getByText(/^Placeholder Plumbing, check \d+/))
  await show(main.getByText('Payments the bank has not cleared'))
  await picture('bank-uncleared')
  await picture('bank-reconciled')
  await press('Finish reconciliation')
  await expect('the finished reconciliation', page.getByText('Reconciliation finished'))
  const sign = async (company) => { await press(/^Sign and lock/); await press(/^Sign/, page.getByRole('dialog')); await expect(`${company} closed`, page.getByText(/is closed$/)) }
  await go('/books/close')
  await press('Sample Maple Holdings LLC')
  await main.getByLabel(/say why/).fill('A tenant paid ahead.')
  await press('Save reason')
  await picture('close-ready')
  await sign('Maple')
  // Copper: QuickBooks shows a bill entered twice. The comparison leads to its entries; the void offers the bill's own month.
  await press('All companies')
  await press('Sample Copper Works LLC')
  await main.getByRole('link', { name: 'Open QuickBooks compare' }).click()
  await expect('both accounts named', main.getByText(/^2 accounts are off: /))
  await picture('compare')
  await main.getByRole('link', { name: /entries for/ }).first().click()
  await expect('the entries', main.getByText(/Statement \d/).first())
  await picture('compare-entries')
  await go('/books/bills')
  await main.getByLabel(/company/i).or(main.locator('select')).first().selectOption({ label: 'Sample Copper Works LLC' })
  await main.getByRole('row', { name: /Statement \d/ }).getByRole('button').first().click()
  await press(/^Void/)
  await page.getByRole('dialog').getByLabel(/Why/).fill('Entered twice')
  await expect('the month that will change', page.getByText(`This changes ${lastMonth}.`))
  await picture('void')
  await press('Void', page.getByRole('dialog'))
  await expect('the void', page.getByText(/^Voided as of/))
  await go('/books/close')
  await press('Sample Copper Works LLC')
  await sign('Copper')
  await press('All companies')
  await expect('three companies closed', main.getByText(/3 of 3/).or(main.locator('p', { hasText: '3 of 3' })))
  await picture('all-closed')

  // Saving a file goes through the host; signing out has nowhere to go.
  await go('/tenants')
  await main.getByRole('button', { name: 'Export CSV' }).click()
  const saved = await page.waitForFunction(() => window.saved[0], null, { timeout: 5_000 }).then((h) => h.jsonValue(), () => null)
  if (!saved || !/\.csv$/.test(saved[0]) || saved[1] < 100) problems.push(`${width}px: Export CSV did not reach the host's save dialog (${JSON.stringify(saved)})`)
  await page.getByRole('button', { name: 'User menu' }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect('Today after signing out', main.getByText(/things need you/))
  await go('/payments'); await go('/ar')

  // Back, then Reset brings the sample company back as it was.
  await page.getByRole('note').getByRole('button', { name: 'Back' }).click()
  await expect('Payments after Back', main.getByRole('heading', { name: 'Payments' }))
  await page.getByRole('note').getByRole('button', { name: 'Reset' }).click()
  await picture('reset')
  await Promise.all([page.waitForEvent('load'), page.getByRole('dialog').getByRole('button', { name: 'Reset' }).click()])
  await page.getByRole('note').waitFor({ timeout: 60_000 })
  await go('/payments')
  await expect('the payment list', main.getByText('Paper Lantern Test Prints'))
  if (await main.getByText('$1,234.56').count()) problems.push(`${width}px: the payment survived a reset`)

  await page.getByRole('note').getByRole('link', { name: 'Start page' }).click()
  await page.getByRole('heading', { name: 'Cover page' }).waitFor()
  await page.getByRole('link', { name: 'Open the trial' }).click()
  await page.getByRole('note').waitFor({ timeout: 60_000 })

  const status = await page.evaluate(async () => (await fetch('/api/leases')).status)
  if (status !== 401) problems.push(`the API answered ${status} without a sign-in`)
  await context.close()
}
for (const mode of ['sandbox']) {
  const { page, context, started } = await open(mode, 1280)
  await started(); await settle(page)
  if (shots) await page.screenshot({ path: join(shots, `${mode}.png`) })
  await context.close()
}
{
  const before = problems.length
  const { page, context } = await open('nowasm', 1280)
  await page.getByRole('alert').waitFor()
  const text = await page.getByRole('alert').innerText()
  if (!/WebAssembly is blocked/.test(text)) problems.push(`no readable message without WebAssembly: ${text}`)
  if (shots) await page.screenshot({ path: join(shots, 'nowasm.png') })
  // The browser itself reports the blocked compile; that is the one expected console error.
  problems.splice(before, problems.length, ...problems.slice(before).filter((p) => !/WebAssembly|wasm/i.test(p) || /readable/.test(p)))
  await context.close()
}
await browser.close()
server.close()
if (problems.length) { console.error(`\n${problems.length} problem(s):\n${[...new Set(problems)].join('\n')}`); process.exit(1) }
if (unbuilt.size) console.log(`not built yet: ${[...unbuilt].join(', ')}`)
console.log('trial version: every page opened, no console errors, no outside requests')
