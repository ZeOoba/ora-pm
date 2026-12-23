// Build of the trial version only (npm run demo:build). The app's own build is vite.config.ts at the root.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const demo = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(demo)
const here = (p: string) => path.join(demo, p)

// The seams between the real app and a sandboxed page. Each swap must match exactly once, so a change in the app
// that moves one fails the build instead of shipping a half-real page.
function trialSwaps(): Plugin {
  const swap = (code: string, id: string, from: string, to: string, times = 1) => {
    const found = code.split(from).length - 1
    if (found !== times) throw new Error(`trial build: expected ${times} of ${JSON.stringify(from)} in ${id}, found ${found}`)
    return code.split(from).join(to)
  }
  return {
    name: 'trial-swaps',
    enforce: 'pre',
    resolveId(source, importer) {
      if (/(^|\/)lib\/supabase$|^\.\/supabase$/.test(source) && importer?.startsWith(path.join(root, 'src'))) return here('src/browser-supabase.ts')
      if (source === './pages/banking/BankingPage') return here('src/BankingWithSample.tsx')
      if (source === './portal/PortalApp') return here('src/PortalNotice.tsx')
      if (source === 'unpdf') return here('src/lease-pdf-stub.ts')
      return null
    },
    transform(code, id) {
      const file = id.split('?')[0]
      // Addresses inside a sandboxed frame are not the page's to change, so the router keeps them in memory.
      if (file === path.join(root, 'src/router.tsx')) return swap(code, id, 'createBrowserRouter', 'createMemoryRouter', 2)
      // A page that is only its heading so far says so. Once the page is written this no longer matches it.
      const unbuilt = file.startsWith(path.join(root, 'src/pages/')) && /export function (\w+)\(\) \{\s*return <PageHeader title="([^"]+)" \/>\s*\}\s*$/.exec(code)
      if (unbuilt) return `import { NotBuiltYet } from ${JSON.stringify(here('src/NotBuiltYet.tsx'))}\nexport function ${unbuilt[1]}() { return <NotBuiltYet title="${unbuilt[2]}" /> }\n`
      // PGlite finds its files relative to its own script; here they are handed to it (demo/src/engine.ts).
      if (file.includes('/@electric-sql/pglite/')) return code.replaceAll('import.meta.url', '"https://trial-files.invalid/pglite.js"')
      // Fonts are inlined into the page: keep Latin, and woff2 only.
      if (file.includes('/@fontsource/') && file.endsWith('.css')) {
        const faces = code.split(/(?=\/\* )/).filter((f) => /^\/\* [a-z-]*latin-\d/.test(f) && !f.includes('latin-ext'))
        if (faces.length !== 1) throw new Error(`trial build: expected one Latin face in ${id}, found ${faces.length}`)
        return faces[0].replace(/, url\([^)]*\.woff\) format\('woff'\)/, '')
      }
      return null
    },
  }
}

export default defineConfig({
  root,
  publicDir: false,
  plugins: [trialSwaps(), react(), tailwindcss()],
  resolve: { alias: { '@': path.join(root, 'src') } },
  define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://local-supabase.invalid"', 'import.meta.env.VITE_SUPABASE_ANON_KEY': '"trial"' },
  build: {
    outDir: here('dist'),
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: () => true,
    cssCodeSplit: false,
    modulePreload: false,
    chunkSizeWarningLimit: 10_000,
    rollupOptions: {
      input: here('src/main.tsx'),
      // One classic script: module scripts need CORS, which a page with an opaque origin does not get.
      output: { format: 'iife', inlineDynamicImports: true, entryFileNames: 'app.js', assetFileNames: 'app[extname]' },
    },
  },
})
