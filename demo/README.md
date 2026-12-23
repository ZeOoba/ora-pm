# Trial version

The real admin app, the real API (`server/index.ts`) and the real migrations, running inside one web page on
PGlite. Sample companies only. Nothing is stored: closing or reloading the page clears every entry.

- `npm run demo:build` seeds a database, builds the page and writes `demo/dist` (about 15 MB). Dates are relative to
  the day of the build, so rebuild before showing it in a later month.
- `npm run demo:verify [screenshot folder]` clicks through it in Chromium under a strict content policy. Needs Playwright.
- To publish: put everything in `demo/dist` beside the folder's own `index.html`, a cover page that is not made here.
  `trial.html` is a complete document and links back to `index.html`. It uses the host's
  `downloads` capability for CSV and IIF files, and says so in words when that is missing.

| Path | What it is |
|---|---|
| `adapter/` | Answers supabase-js by running SQL on PGlite. Route tests use it through `tests/fixtures/pglite-supabase.ts`. |
| `seed/` | One file per module, run in the order of `SEED_MODULES` in `seed/index.ts`. New modules go before `monthEnds`, which signs and locks. `ctx.at(date, ...)` runs a step as if on that day. |
| `src/` | The page around the app: loading screen, label and Reset bar, sign-in stand-in, sandbox workarounds. |
| `vite.config.ts` | The few files swapped for the trial build. A swap that no longer matches fails the build. |

## Last month, as the visitor finds it

Sample Heron is closed. Sample Copper has one difference from QuickBooks: a utility bill entered twice; voiding it
offers that month by itself. Sample Maple waits for its bank statement, which the Bank matching page offers. `demo:verify` and
`tests/demo/seed.test.ts` both do all of it.

A page of the app that is only a heading so far shows "Not built yet" here, without any change to the app.

Not included: the tenant portal, lease PDF reading, card and bank payments, printing.
