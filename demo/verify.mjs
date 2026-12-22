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
const SKELETON = ['<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)}body{margin:0;font:14px system-ui}img{max-width:100%}[hidden]{display:none!important}</style></head><body>', '</body></html>']

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  const [, mode, file = ''] = url.pathname.split('/')
  const name = file || 'index.html'
  try {
    let body = readFileSync(join(dist, name))
    if (name === 'index.html' && mode !== 'raw') body = SKELETON[0] + body + SKELETON[1]
    const csp = policy(mode !== 'nowasm') + (mode === 'sandbox' ? '; sandbox allow-scripts allow-forms' : '')
    res.writeHead(200, { 'Content-Type': `${name.endsWith('.js') ? 'text/javascript' : 'text/html'}; charset=utf-8`, 'Content-Security-Policy': csp })
    res.end(body)
  } catch { res.writeHead(404).end() }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch()
const problems = []
const headingOnly = new Set() // modules whose screens are not merged yet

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
  await page.goto(`${base}/${mode}/`)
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
    else if (s.text.trim().length < 20) headingOnly.add(path)
    if (s.label !== 0) problems.push(`${width}px ${path}: the sample label is not at the top`)
    if (s.wide > 0) problems.push(`${width}px ${path}: page scrolls sideways by ${s.wide}px`)
    if (shots && mode === 'wrapped') await page.screenshot({ path: join(shots, `${width}-${path === '/' ? 'today' : path.slice(1).replaceAll('/', '-')}.png`) })
  }
  console.log(`${mode} ${width}px: ${paths.length} pages`)
  return { page, context, menu, nav }
}

// Every page at both widths, then a real entry: record a payment, see it in the list, reset, see it gone.
for (const width of [1280, 375]) {
  const { page, context, menu, nav } = await walk('wrapped', width)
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

  const status = await page.evaluate(async () => (await fetch('/api/leases')).status)
  if (status !== 401) problems.push(`the API answered ${status} without a sign-in`)
  await context.close()
}
for (const mode of ['raw', 'sandbox']) {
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
if (headingOnly.size) console.log(`heading only (module not merged yet): ${[...headingOnly].join(', ')}`)
console.log('trial version: every page opened, no console errors, no outside requests')
