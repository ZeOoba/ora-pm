# ora-pm: instructions for Claude Code

Property-management app for an industrial/flex portfolio: an admin console (`src/pages`) and a tenant portal (`src/portal`), served by one Hono API (`server/`) on Cloudflare Pages Functions, with Supabase Postgres.

`README.md` is the reference for architecture, routes, environment variables, deployment and scheduled jobs. Read the section you need there. This file holds only the rules that are easy to break.

## Before anything else

- **A merge to `main` deploys to production.** Open a pull request and stop. Merge, or run the DB Migrate workflow, only when the owner says so in the current conversation; then follow the `merge-and-apply` skill.
- **This repository is public**, including commit messages, branch names, PR text and CI logs. Never put tenant names, real rents or balances, deal terms or secrets in any of them. Use invented names in tests and fixtures.
- **This app moves real money.** When a billing, payment, CAM or ledger rule is unclear, ask. Do not guess.
- **Never call the live cron endpoints or the billing scripts to test something.** They post real charges. Test with Vitest.
- **Do not change** DNS, custom domains, Supabase Auth settings or production secrets without the owner's explicit go-ahead.

## Working in the repo

- Other sessions may be using the main checkout. Work in a separate git worktree on a branch cut from a freshly fetched `origin/main`, and stage files by path.
- Leave the main checkout on `main`: a scheduled task runs `scripts/trigger-billing.ps1` from it. Merging a change to that script does not update the copy that runs. Tell the owner the main checkout needs a fast-forward before the 1st of the month.
- Run `python scripts/install_prepush_hook.py` once per clone. Never bypass the pre-push confidentiality scan.

## Commands

```bash
npm ci
npm run typecheck && npm run lint && npm test   # required before every push; lint allows no warnings
npx vitest run tests/lib/<file>.test.ts         # one file while iterating
npm run check:refute -- --strict                # money-review gate, against origin/main
npm run check:migrations -- --base=origin/main  # migration numbering, after git fetch
```

- `npm run dev` serves the front end only, with no API. For both, run `npm run build`, then `npx wrangler pages dev ./dist`.
- `npm run verify:gl-sql` needs `GL_TEST_DATABASE_URL` set to an empty, throwaway Postgres. Never point it at a real database.
- `npm run eval:lease-intake-model` spends real API money. Ask first.

## Changing money code

"Money code" means any file in `FINANCIAL_SOURCE_PATHS` (`scripts/check-refute-required.ts`), and any migration that names a financial table or a `gl_` object.

- Get an independent adversarial review that tries to break the change, then add a `Refute-Reviewed: <what was reviewed and the result>` trailer to the commit. CI fails without it. Never write the trailer for a review that did not happen. `Refute-Skip:` needs a real reason.
- When a new file starts posting charges, recording payments or calling Stripe, add it to `FINANCIAL_SOURCE_PATHS` and to `tests/unit/check-refute-required.test.ts`.
- Keep every charge and payment write idempotent. The primary and backup billing triggers can both fire.
- Leave voided charges out of anything that sums or lists what is owed (`voided_at IS NULL`).
- Autopay debits only the month's automatic lines. A new charge type that should autopay goes in `MONTHLY_AUTO_TYPES` (`server/routes/cron.ts`) and in the matching list in the `reserve_autopay_payment` SQL function.
- Do not turn on `LATE_FEES_ENABLED`. The README explains what must be true first.
- Do not merge billing, autopay, schedule or charge changes in the days before the 1st, or while billing runs on days 1 to 3.

## Database changes

Read `supabase/migrations/README.md` first.

- Add a new `NNNN_lower_snake.sql`, numbered above everything on `main`. Check the number again before merging, because parallel sessions collide. Never edit, rename or renumber an existing migration.
- Make it safe to run twice. `tests/db/real-postgres-migrations.test.ts` replays the migrations on real Postgres.
- Merging does not apply a migration, and the deploy fails while one is unapplied. State the deploy order in the PR template.
- If you change a policy or an RLS-enabled table, update the manifest in `tests/db/rls-inventory.test.ts`.

## API and security

- **RLS does not protect API requests.** The API uses the service-role key, which bypasses it. Every portal and Stripe handler must first resolve the caller's tenant by `auth_user_id`, then scope each query to that tenant. Never trust a `tenant_id` or `lease_id` from the client.
- New `/api/*` routes require an admin by default. Do not add to `ADMIN_EXEMPT` (`server/index.ts`) unless the route authenticates itself.
- A new route that changes something needs a rule in `server/lib/admin-permissions.ts` saying which roles may use it. Until then only owners can, and a test fails.
- Keep the webhook route mounted before CORS. Stripe signature checks need the raw body.
- Lease intake fails closed. Keep the confidential-term scans before and after extraction, and never send PDF bytes to the model.
- The default model id lives only in `server/lib/models.ts`.
- When code reads a new environment variable, classify it in `scripts/check-deploy-env.mjs`.

## Front end

Read `docs/design-system.md` before UI work. Lint or tests enforce most of these:

- Use design tokens, never hex colors or raw Tailwind gray, blue, green or red.
- Use `DataTable` for data tables, `ConfirmDialog` instead of `confirm()` or `alert()`, and the single `<Toaster />` in `App.tsx`.
- Fill dropdowns with `api.listAll`. `api.list` returns one page.
- Wrap query content in `QueryState`, so a failed read never shows as zero.
- Format dates with `formatDate` (`src/lib/format.ts`). `new Date('YYYY-MM-DD')` can show the previous day.

## Shared contract

`contracts/` is a copy owned by the `ora-skills` repo. Never edit it here. Change it there and sync it over.

## Keeping this file useful

Put reference detail in the README and keep this file to rules. If a description here no longer matches the code, trust the code and correct this file in the same PR. The safety rules stand until the owner changes them.
