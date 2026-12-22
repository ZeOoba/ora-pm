# Trial version

The real admin app, the real API (`server/index.ts`) and the real migrations, running inside one web page on
PGlite. Sample companies only. Nothing is stored: closing or reloading the page clears every entry.

- `npm run demo:build` seeds a database, builds the page and writes `demo/dist` (about 15 MB). Dates are relative to
  the day of the build, so rebuild before showing it in a later month.
- `npm run demo:verify [screenshot folder]` clicks through it in Chromium under a strict content policy. Needs Playwright.
- To publish: `index.html` is the page; every other file goes beside it under the same name. It uses the host's
  `downloads` capability for CSV and IIF files, and says so in words when that is missing.

| Path | What it is |
|---|---|
| `adapter/` | Answers supabase-js by running SQL on PGlite. Route tests use it through `tests/fixtures/pglite-supabase.ts`. |
| `seed/` | One file per module, run in the order of `SEED_MODULES` in `seed/index.ts`. New modules go before `lock`. |
| `src/` | The page around the app: loading screen, label and Reset bar, sign-in stand-in, sandbox workarounds. |
| `vite.config.ts` | The few files swapped for the trial build. A swap that no longer matches fails the build. |

Not included: the tenant portal, lease PDF reading, card and bank payments, printing.
