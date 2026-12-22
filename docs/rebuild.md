# QuickBooks comparison and source-paper rebuild

Two tools that share one aim: prove the books from something other than themselves.

- **QuickBooks compare** (Books → QuickBooks compare): a month's QuickBooks trial balance next to our ledger. Every difference needs a document and a reason before the month counts as tied.
- **Rebuild** (`scripts/rebuild`): makes a company's books again from bank statements, manager statements, loan statements, closings, bills, leases and the CPA's schedules, then says which months it could complete and what stopped the others. It runs on private folders and never touches the app's database.

Real papers and closed books are private. Every command refuses to run when any of its folders is inside this repository or another worktree of it, including through links.

## Comparison

The measure is **unexplained dollars per company per month**: the sum over accounts of |our balance − QuickBooks − explained|. A posting in the wrong account shows in two accounts and counts twice. An explanation is an exact signed amount (debit positive), so one that is too small, too large or out of date leaves dollars unexplained. Explanations and imports never post to the journal and cannot be edited; they can be withdrawn or replaced.

QuickBooks shows income and expense from January 1 and moves earlier years to Retained Earnings, so our ledger is shown the same way. A company with earlier years needs its `retained_earnings` account role; until then the earlier years stay unexplained. A closing entry dated December 31 would make December differ from QuickBooks, which posts none.

The rules live in `supabase/migrations/0048_qb_compare.sql`. `close_check_quickbooks` gives the month-end close its answer.

## Running a rebuild

```
npx tsx scripts/rebuild/run.ts sample  --out /private/try --seed 1          # invented companies, to see the shapes
npx tsx scripts/rebuild/run.ts rebuild --data /private/papers-data --out /private/rebuilt
npx tsx scripts/rebuild/run.ts detect  --data /private/papers-data --books /private/qb-journals --out /private/findings
```

The data folder:

| Path | What it is |
|---|---|
| `companies.json` | The setup: companies, charts, which account each category uses, bank accounts, managers, loans, expected papers |
| `facts/**/*.json` | One file per paper, in the format below |
| `papers/<document>` | Optional. The paper itself; when present, its SHA-256 must match the facts file |
| `resolutions.json` | Optional. Decisions on conflicts |

`detect` reads `<company id>.csv`: QuickBooks Desktop's Journal report with the columns Trans #, Type, Date, Num, Name, Memo, Account, Debit, Credit.

Output: `coverage.md` (start here), `ledger.json`, `trial-balances/<company>/<YYYY-MM>.csv`, `not-posted.json`, `conflicts.json`, `balance-checks.json`, `papers-refused.json`, `duplicate-papers.json`.

## The facts format (`rebuild-facts/1`)

One JSON file per paper. The exact schema is `server/lib/rebuild/facts.ts`; unknown fields are refused.

```json
{
  "format": "rebuild-facts/1",
  "id": "plum-op-2024-01",
  "kind": "bank_statement",
  "company": "plum",
  "subject": "plum-op",
  "document": "2024-01 operating.pdf",
  "sha256": "<64 hex characters>",
  "period_start": "2024-01-01",
  "period_end": "2024-01-31",
  "status": "readable",
  "facts": [
    { "id": "f1", "type": "bank_transaction", "date": "2024-01-09", "amount_cents": -45000, "description": "CHECK 1043 STURDY DOORS",
      "source": { "document": "2024-01 operating.pdf", "sha256": "<same>", "page": 2, "quote": "01/09 CHECK 1043 STURDY DOORS 450.00" } }
  ]
}
```

Rules for whoever extracts:

1. Every fact names its document, hash and page, and quotes the text. **Every amount in a fact must be printed in its quote**, or the paper is refused.
2. Amounts are whole cents. Read what is printed. Never compute, round, net or fill in an amount.
3. Read every line. A statement's opening balance, lines and closing balance must add up, and the report says when they do not. Always include the closing balance.
4. `status`: `readable`, `partial` (say in `note` what could not be read) or `unreadable` (no facts). Do not guess at a smudged number; mark the paper partial.
5. `subject` is the bank account, loan or manager key from `companies.json`.

| Paper kind | Fact types |
|---|---|
| `bank_statement` | `bank_balance` (opening, closing), `bank_transaction` (money in positive, out negative) |
| `manager_statement` | `manager_balance`, `manager_charge` (billed to tenants), `manager_receipt`, `manager_payment`, `manager_remittance` (positive to the owner, negative from the owner) |
| `loan_statement` | `loan_payment` (total, principal, interest, escrow, fees; must add up), `loan_balance`, `escrow_payment` |
| `closing_statement` | `closing_line`: one side of this company's entry. `cash` = money wired; `loan.<key>` and `escrow.<key>` = that loan |
| `tax_bill`, `insurance_bill`, `invoice` | `bill`, with service dates when it covers a term |
| `lease` | `lease_charge` (monthly, billed on the 1st; a partial month is its own fact), `lease_deposit` |
| `deposit_detail` | `deposit_item`: the checks inside one bank deposit, sharing a `batch` |
| `owner_record` | `owner_record`: a distribution or contribution |
| `cpa_schedule` | `depreciation` (on a date, or in equal months), `cpa_line` (adjusting and year-end reclassification entries) |
| `opening_balance` | `opening_line`, dated the day before `books_from` |

## How facts become entries

**A plug cannot be written.** An entry line holds no typed amount. It lists the facts it is made of and its amount is their plain sum; parts cannot be subtracted, so "whatever is left" has no way to be expressed. An amount can be used once as a debit and once as a credit. An entry whose cited amounts do not balance is refused, not completed. Accounts such as Suspense or Ask My Accountant are refused. After the run a separate pass re-derives every line from the facts (`server/lib/rebuild/ledger.ts`).

| Situation | What is posted |
|---|---|
| Cash | Only what a bank statement line shows. Other papers say what it was for |
| Outside manager | Gross rents and each cost, in an account for the cash the manager holds. The remittance moves cash to the bank on the bank's date. Never the net as income |
| Bills | Accrual: on the bill date to payables, then paid. Cash: on the payment date. Bills for a term spread evenly for the categories listed in `spread_categories` (accrual only) |
| Rent | Accrual: what the manager billed, or the lease when no manager statement covers the month. Cash: when received |
| Loan payment | Principal, interest, escrow and fees from the loan statement, on the bank's date |
| Escrow | The lender's payment settles the tax or insurance bill |
| Closing | Every stated line, once each wire is found on a bank statement or in an owner record |
| Depreciation, reclassifications | As the CPA states them |
| Between companies | Both sides from both statements. If the other company's statement is missing, one side is posted and marked. If it is there and does not show the transfer, neither is |

A payment is matched by exact amount, a date window and the name in the bank description. An unnamed check is matched only when one vendor and account could explain it, and is marked "amount and date only". If two papers could explain a line, it is not posted.

**Conflicts** keep both papers and quote both. Two amounts for one invoice, two versions of a manager statement and two splits of a loan payment are not posted until someone decides. To decide, add to `resolutions.json`:

```json
[{ "conflict": "<id from conflicts.json>", "keep_fact": "<fact id>", "reason": "The manager reissued it on Feb 9", "decided_by": "pat" }]
```

**Coverage.** A company-month is complete only when every expected paper is there and readable, everything on them is posted, no conflict is open and every printed balance agrees. Trial balances are running totals, so read any month after the first incomplete one with care.

## Detectors

They run on any books: the app's ledger (QuickBooks compare → Possible errors), a rebuilt ledger or an imported QuickBooks journal. Each finding names its entries, amount, confidence and a balanced correcting entry for approval, or the paper needed to write one. Nothing is applied. Confidence is how strong the rule is, not a measured probability.

Distributions in expense; deposits in income; loan payments in operating costs; capital work in expense; bills booked twice; transfers between companies booked on one side or as income; months missing a recurring item; a manager's statement that disagrees with the books (needs papers, so it runs only from the command line).

They read names and memos, so books with empty memos will hide errors from them. No finding is not proof of clean books.

## Scoring

The person or agent that scores must not be the one that builds or tunes. `scripts/rebuild/score.ts` shares no code with the engine and prints counts only; hidden values appear only with `--reveal`.

```
npx tsx scripts/rebuild/score.ts tb       --rebuilt /private/rebuilt/trial-balances --hidden /private/closed
npx tsx scripts/rebuild/score.ts findings --found /private/findings/findings.json   --hidden /private/closed
```

`--hidden` holds `<company id>/<YYYY-MM>.csv` (Account, Debit, Credit, TOTAL) and, for findings, `errors.json`. `run.ts sample` writes an example of every file. Scoring the same hidden books again and again while changing the engine is tuning on them.

## Results on invented companies

`scripts/rebuild/generator.ts` invents companies, their papers, their true books and closed books with planted errors and look-alikes. The rules were written against seeds 1–44 with one set of wording; the results below use seeds and wording never tuned on (`evaluate.ts --seeds 2001-2040 --held-out`).

| Measure (40 portfolios) | Result |
|---|---|
| Every paper present: company-months tied to the cent | 5,868 of 5,868 |
| About 5% of papers missing, unreadable, misread or duplicated: company-months tied | 1,032 of 5,868 |
| Of those not tied, wrong with no incomplete month reported at or before them | 0 |
| Planted errors found | 1,637 of 1,651 (99.2%) |
| False alarms, books with errors / books without | 2 / 0 |
| Look-alikes flagged by mistake | 0 of 2,505 |

The 14 misses are all capital work booked as expense. Balances run forward, so one missing paper leaves every later month of that company untied; that is why the second row is low. The third row checks only that a warning came first, not that it named the right account.

These numbers show the engine follows its own rules on clean, invented papers. The generator and the rules have the same author, so real papers, with stranger names and layouts, will do worse. Expect the first real run to be mostly a list of missing papers and account choices.

## Not handled

- Partial months, percentage rent and annual CAM reconciliations are not computed; give them as their own facts.
- Accrued interest at month end is not recorded unless a CPA entry states it.
- A sale is posted as the closing statement states it; removing cost and depreciation needs a CPA entry.
- A bank payment covering part of a bill, or two vendors at once, is left unposted.
- A repayment between companies is recorded gross in due from and due to, unless both roles use one account.
