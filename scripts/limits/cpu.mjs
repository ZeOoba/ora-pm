#!/usr/bin/env node
// CPU time of recorded requests, with the database's time left out: every reply comes from the recording.
//   LIMITS_OUT=/tmp/rec CI=1 npx vitest run tests/limits          (add LIMITS_SIZE=double for twice of everything)
//   node scripts/limits/cpu.mjs /tmp/rec [--samples 7] [--warm 20] [--workerd] [--only text]
// "first" is a new isolate that has only answered /api/health; an owner's few requests a day mostly meet one.
// "warm" is the median of later runs in the same isolate. --workerd runs Cloudflare's own runtime through Miniflare
// (no account, no network) and counts that whole process, so it includes work Cloudflare may not bill.
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const self = fileURLToPath(import.meta.url)
const root = resolve(dirname(self), '../..')
const args = process.argv.slice(2)
const opt = (name, otherwise) => { const i = args.indexOf(`--${name}`); return i < 0 ? otherwise : args[i + 1] }
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
/** Slow requests repeat fewer times: after this long, three warm runs are enough. */
const ENOUGH_MS = 1500
const round = (n) => Math.round(n * 10) / 10

/** Answers each call with the recorded reply to the same method and path, in order. */
export function replayer(exchanges) {
  const enc = new TextEncoder()
  const saved = exchanges.map((x) => ({ key: `${x.method} ${new URL(x.url).pathname}`, status: x.status, headers: x.headers, body: enc.encode(x.body) }))
  let queues
  let missed = 0
  return {
    reset() { queues = new Map(); for (const s of saved) { const q = queues.get(s.key); if (q) q.push(s); else queues.set(s.key, [s]) } },
    answer(method, url) {
      const s = queues.get(`${method} ${new URL(url).pathname}`)?.shift()
      if (!s) { missed++; return new Response('{"message":"not recorded"}', { status: 500 }) }
      return new Response(s.status === 204 || s.status === 304 ? null : s.body, { status: s.status, headers: s.headers })
    },
    get missed() { return missed },
  }
}

async function inNode(file, bundle, warm) {
  const rec = JSON.parse(readFileSync(file, 'utf8'))
  const { default: app } = await import(pathToFileURL(bundle).href)
  const r = replayer(rec.exchanges)
  globalThis.fetch = async (input, init) => r.answer(init?.method ?? input?.method ?? 'GET', typeof input === 'string' ? input : input.href ?? input.url)
  console.error = console.warn = () => {}
  await (await app.request('/api/health', {}, rec.env)).text()
  const times = []
  let peak = 0
  const until = Date.now() + ENOUGH_MS
  for (let i = 0; i <= warm && (i < 4 || Date.now() < until); i++) {
    r.reset()
    globalThis.gc?.()
    const heap = process.memoryUsage()
    const t = process.cpuUsage()
    const res = await app.request(rec.path, rec.request, rec.env)
    const bytes = (await res.arrayBuffer()).byteLength
    const u = process.cpuUsage(t)
    times.push((u.user + u.system) / 1000)
    const now = process.memoryUsage()
    if (i === 0) peak = now.heapUsed + now.external - heap.heapUsed - heap.external
    if (i === 0 && (res.status !== rec.status || r.missed)) throw new Error(`${rec.name}: replay gave ${res.status} (${bytes} bytes), recording ${rec.status}; ${r.missed} calls not recorded`)
  }
  return { first: times[0], warm: warm ? median(times.slice(1)) : null, heap_mb: peak / 1e6 }
}

/** Nanoseconds of CPU used by a process, all threads. */
const cpuOf = (pid) => readdirSync(`/proc/${pid}/task`).reduce((n, t) => { try { return n + Number(readFileSync(`/proc/${pid}/task/${t}/schedstat`, 'utf8').split(' ')[0]) } catch { return n } }, 0) / 1e6
const childrenOf = (pid) => readdirSync(`/proc/${pid}/task`).flatMap((t) => { try { return readFileSync(`/proc/${pid}/task/${t}/children`, 'utf8').split(' ').filter(Boolean).map(Number) } catch { return [] } })

async function inWorkerd(file, bundle, warm) {
  const { Miniflare } = await import('miniflare')
  const rec = JSON.parse(readFileSync(file, 'utf8'))
  const r = replayer(rec.exchanges)
  const mf = new Miniflare({
    modules: [{ type: 'ESModule', path: 'app.mjs', contents: readFileSync(bundle, 'utf8') }], compatibilityDate: '2024-09-23', bindings: rec.env,
    outboundService: (req) => r.answer(req.method, req.url),
  })
  try {
    await mf.ready
    const pid = childrenOf(process.pid).find((p) => readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('workerd'))
    const settle = () => new Promise((ok) => setTimeout(ok, 60))
    await (await mf.dispatchFetch('http://localhost/api/health')).text()
    const times = []
    let lost = 0
    let failed = 0
    const until = Date.now() + ENOUGH_MS
    for (let i = 0; i <= warm && (i < 4 || Date.now() < until); i++) {
      r.reset()
      await settle()
      const t = cpuOf(pid)
      const res = await mf.dispatchFetch(`http://localhost${rec.path}`, rec.request)
      await res.arrayBuffer()
      await settle()
      // The local link to Miniflare sometimes drops a connection; such a run says nothing about the app.
      if (res.status !== rec.status || r.missed > lost) {
        lost = r.missed
        if (i === 0 || ++failed > warm) throw new Error(`${rec.name}: replay gave ${res.status}, recording ${rec.status}; ${r.missed} calls not recorded`)
        continue
      }
      times.push(cpuOf(pid) - t)
    }
    return { first: times[0], warm: warm ? median(times.slice(1)) : null, heap_mb: null }
  } finally { await mf.dispose() }
}

async function main() {
  const dir = resolve(args[0])
  const samples = Number(opt('samples', '7'))
  const warm = Number(opt('warm', '20'))
  const only = opt('only')
  const tmp = mkdtempSync(join(tmpdir(), 'limits-'))
  const bundle = join(tmp, 'app.mjs')
  await build({
    entryPoints: [join(root, 'server/index.ts')], bundle: true, format: 'esm', platform: 'browser', conditions: ['workerd', 'worker', 'browser'], outfile: bundle, logLevel: 'error', external: ['node:*'],
    // Repeating one request would trip the rate limiter, which costs nothing worth measuring.
    plugins: [{ name: 'no-rate-limit', setup: (b) => b.onLoad({ filter: /server\/lib\/rate-limit\.ts$/ }, () => ({ contents: 'export const checkRateLimit = async () => ({ allowed: true, retryAfterMs: 0 })' })) }],
  })
  try {
    for (const f of readdirSync(dir).filter((x) => /^\d+\.json$/.test(x)).sort()) {
      const rec = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      if (only && !rec.name.includes(only)) continue
      const runs = Array.from({ length: samples }, () => {
        const p = spawnSync(process.execPath, ['--expose-gc', self, args.includes('--workerd') ? '--one-workerd' : '--one', join(dir, f), bundle, String(warm)], { encoding: 'utf8', maxBuffer: 1e8 })
        if (p.status !== 0) throw new Error(`${rec.name}: ${p.stderr.slice(-800)}`)
        return JSON.parse(p.stdout.trim().split('\n').at(-1))
      })
      const first = runs.map((r) => r.first)
      console.log(JSON.stringify({
        name: rec.name, group: rec.group, calls: rec.exchanges.length, first_ms: round(median(first)), first_low: round(Math.min(...first)), first_high: round(Math.max(...first)),
        warm_ms: warm ? round(median(runs.map((r) => r.warm))) : null, heap_mb: runs[0].heap_mb === null ? null : round(median(runs.map((r) => r.heap_mb))), out_kb: round(rec.out_bytes / 1024),
      }))
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

const one = { '--one': inNode, '--one-workerd': inWorkerd }[args[0]]
if (one) { console.log(JSON.stringify(await one(args[1], args[2], Number(args[3])))); process.exit(0) } else await main()
