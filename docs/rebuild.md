# QuickBooks comparison and source-paper rebuild

Two tools that share one aim: prove the books from something other than themselves.

- **QuickBooks compare** (Books → QuickBooks compare): a month's QuickBooks trial balance next to our ledger. Every difference needs a document and a reason before the month counts as tied.
- **Rebuild** (`scripts/rebuild`): makes a company's books again from bank statements, manager statements, loan statements, closings, bills, leases and the CPA's schedules, then says which months it could complete and what stopped the others. It runs on private folders and never touches the app's database.

Real papers and closed books are private. Every command refuses to run when any of its folders is inside this repository or another worktree of it, including through links.

## Comparison

The measure is **unexplained dollars per company per month**: the sum over accounts of |our balance − QuickBooks − explained|. A posting in the wrong account shows in two accounts and counts twice. An explanation is an exact signed amount (debit positive), so one that is too small, too large or out of date leaves dollars unexplained. Explanations and imports never post to the journal and cannot be edited; they can be withdrawn or replaced.

QuickBooks shows income and expense from January 1 and moves earlier years to Retained Earnings, so our ledger is shown the same way. A company with earlier years needs its `retained_earnings` account role; until then the earlier years stay unexplained. A closing entry dated December 31 would make December differ from QuickBooks, which posts none.

The rules live in `supabase/migrations/0049_qb_compare.sql`. `close_check_quickbooks` gives the month-end close its answer.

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

Output: `coverage.md` (start here), `ledger.json`, `trial-balances/<company>/<YYYY-MM>.csv`, `gaps.json`, `not-posted.json`, `not-used.json`, `conflicts.json`, `balance-checks.json`, `papers-refused.json`, `duplicate-papers.json`. Use an empty output folder for each run.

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

1. Every fact names its document, hash and page, and quotes the text. **Every amount in a fact must be printed in its quote**, with cents, a dollar sign or a thousands comma, or the paper is refused. A bare `1043` is a check number, not $1,043. A "readable" paper with no facts is refused too.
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

**A plug cannot be written.** An entry line holds no typed amount. It lists the facts it is made of and its amount is their plain sum; parts cannot be subtracted, so "whatever is left" has no way to be expressed. An amount can be used once as a debit and once as a credit. An entry whose cited amounts do not balance is refused, not completed. Accounts such as Suspense or Ask My Accountant are refused, and so is a bank rule that names nobody, such as `CHECK`. After the run a separate pass re-derives every line from the facts (`server/lib/rebuild/ledger.ts`).

| Situation | What is posted |
|---|---|
| Cash | Only what a bank statement line shows. Other papers say what it was for |
| Outside manager | Gross rents and each cost, in an account for the cash the manager holds. The remittance moves cash to the bank on the bank's date. Never the net as income |
| Bills | Accrual: on the bill date to payables, then paid. Cash: on the payment date. Bills for a term spread evenly for the categories listed in `spread_categories` (accrual only) |
| Rent | Accrual: what the manager billed, or the lease when no manager statement covers the month. Cash: when received |
| Loan payment | Principal, interest, escrow and fees from the loan statement, on the bank's date |
| Escrow | The lender's payment settles the tax or insurance bill |
| Closing | Every stated line, once each wire is found on a bank statement or in an owner record. A refund to the buyer may arrive up to 120 days later |
| Loan payoff | The closing statement's line. The same payoff on the old lender's last statement is matched to it, not posted again |
| Money the bank takes back | A returned or corrected line undoes the earlier entry in full, so the rent or bill is open again. If two earlier lines fit, neither is chosen |
| Change of manager | Money one manager passes to the next, from both statements. It never reaches the bank |
| Change of bank | A closing withdrawal and an opening deposit of the same amount are one transfer |
| Remittance, manager's statement missing | From the manager's account to the bank, marked. What the manager collected and spent stays unknown |
| Depreciation, reclassifications | As the CPA states them |
| Between companies | Both sides from both statements. If the other company's statement is missing, one side is posted and marked. If it is there and does not show the transfer, neither is |

A payment is matched by exact amount, a date window and the name in the bank description. An unnamed check is matched only when one vendor and account could explain it, and is marked "amount and date only". If two papers could explain a line, it is not posted.

**Conflicts** keep both papers and quote both. Two amounts for one invoice, two versions of a manager statement, two splits of a loan payment, two sets of opening balances and two lease papers for the same months are not posted until someone decides. When a second paper seems to repeat a bill, a CPA entry or depreciation, the first is used and the second waits; resolve it with no `keep_fact` if both are real. To decide, add to `resolutions.json`:

```json
[{ "conflict": "<id from conflicts.json>", "keep_fact": "<fact id>", "reason": "The manager reissued it on Feb 9", "decided_by": "pat" }]
```

**Coverage.** A company-month is complete only when every expected paper is there and readable, everything on them is posted, no conflict is open and every printed balance agrees. 

| State | Meaning |
|---|---|
| complete | Every paper is here and posted, and so is everything before it |
| carried | This month's own papers are all here and posted, but an earlier gap is still in its balances |
| incomplete | A paper of this month is missing, refused, unreadable or in doubt |

**Gaps.** `gaps.json` and `coverage.md` list each missing or conflicting paper once, with the accounts it can change and, where a paper prints it, the exact amount the books still need. A later statement restates its own balance, so after one missing bank statement the cash amount is known again from the next one. Nothing in a gap is posted, and the other side of an unknown amount is never worked out as what is left: it says "not known".

A gap also appears for papers nobody listed as expected but whose absence shows: opening balances when a statement starts above zero, a year of depreciation for a company with a building, a lease for a tenant who pays, a bill the lender paid, and a vendor that billed six months running and then did not.

`not-used.json` accounts for every other fact, with the reason. Look there for papers dated outside the books: often a misread year.

## Detectors

They run on any books: the app's ledger (QuickBooks compare → Possible errors), a rebuilt ledger or an imported QuickBooks journal. Each finding names its entries, amount, confidence and a balanced correcting entry for approval, or the paper needed to write one. Nothing is applied. Confidence is how strong the rule is, not a measured probability.

Distributions in expense; deposits in income; loan payments in operating costs; capital work in expense; bills booked twice; transfers between companies booked on one side or as income; months missing a recurring item; a manager's statement that disagrees with the books (needs papers, so it runs only from the command line).

In the app they use its own records instead of memos (`server/lib/compare-findings.ts`): the vendor and number of each bill, the lease behind each charge, what was voided, and which bank lines are still waiting.

- **Bill entered twice**: compares bills, paid or not, on either basis. It asks when a vendor that bills once a month has two for the same amount, when one bill has two kinds of number, or when one number sits under two spellings of a vendor. It leaves alone different buildings, suites or meters, a fixed fee billed early, repeat visits at one price, and a bill already credited.
- **Monthly item missing**: counts bills by their own date and charges by lease, inside the lease term. A tenant paying late is on the receivables page, not here. An item made from the bank statement is asked about only once that month's statement is in.

For papers and imported QuickBooks journals they read names and memos, so books with empty memos will hide errors from them. No finding is not proof of clean books.

## Scoring

The person or agent that scores must not be the one that builds or tunes. `scripts/rebuild/score.ts` shares no code with the engine and prints counts only; hidden values appear only with `--reveal`.

```
npx tsx scripts/rebuild/score.ts tb       --rebuilt /private/rebuilt/trial-balances --hidden /private/closed --gaps /private/rebuilt/gaps.json
npx tsx scripts/rebuild/score.ts findings --found /private/findings/findings.json   --hidden /private/closed
```

`--hidden` holds `<company id>/<YYYY-MM>.csv` (Account, Debit, Credit, TOTAL) and, for findings, `errors.json`. `run.ts sample` writes an example of every file. Keep it apart from the engine's folders; the scorer refuses otherwise. With `--gaps`, months that do not tie are split into explained to the cent, explained by a named paper with some amounts not known, and not explained. A wrong stated amount counts as not explained. Scoring the same hidden books again and again while changing the engine is tuning on them.

## Results on invented companies

`scripts/rebuild/generator.ts` invents companies, their papers, their true books and closed books with planted errors and look-alikes. The results below use seeds never looked at (`evaluate.ts --seeds 9001-9040 --held-out`).

| Measure (40 portfolios) | Result |
|---|---|
| Every paper present: company-months tied to the cent | 5,580 of 5,580 |
| About 5% of papers missing, unreadable, misread or duplicated: company-months tied | 1,099 of 5,580 |
| Not tied, stated amounts explain every cent | 31 of 4,481 |
| Not tied, every wrong account has a named paper, some amounts not known | 4,428 of 4,481 |
| Not tied and not explained | 22 of 4,481 |
| Not tied only because of an earlier month | 3,193 of 4,481 |
| Months called complete that were wrong | 0 |
| Accounts named as affected that really were | 42% |
| Planted errors found / false alarms | 1,622 of 1,623 / 0 |

"Explained" here means the output names the paper and the accounts. It does not mean the amount is known: 48% of the dollars of difference have an exact amount. A missing paper is named with every account it could change, so more than half of the accounts named turn out to be right.

A reviewer also wrote papers for three companies by hand, without reading the generator (`tests/fixtures/rebuild-hand-papers.ts`). The engine first tied 29 of their 57 company-months and called 9 wrong months complete; after fixes it ties all 57. With each of the 206 papers removed in turn, 1 of 1,949 untied months was not explained. Those papers were then used to fix the engine, so they are no longer an independent test.

Expect real papers, with stranger names and layouts, to do worse. Expect the first real run to be mostly a list of missing papers and account choices.

## Not handled

- Partial months, percentage rent and annual CAM reconciliations are not computed; give them as their own facts.
- Accrued interest at month end is not recorded unless a CPA entry states it.
- A sale is posted as the closing statement states it; removing cost and depreciation needs a CPA entry.
- A manager's payment with no invoice is a cost on the payment date; on the accrual basis the bill may belong to an earlier month.
- A bank payment covering part of a bill, or two vendors at once, is left unposted.
- A repayment between companies is recorded gross in due from and due to, unless both roles use one account.
