# QuickBooks comparison and source-paper rebuild

Two tools that share one aim: prove the books from something other than themselves.

- **QuickBooks compare** (Books → QuickBooks compare): a month's QuickBooks trial balance next to our ledger. Every difference needs a document and a reason before the month counts as tied.
- **Rebuild** (`scripts/rebuild`): makes a company's books again from bank statements, manager statements, loan statements, closings, bills, leases and the CPA's schedules, then says which months it could complete and what stopped the others. It runs on private folders and never touches the app's database.

Real papers and closed books are private. Every command refuses to run when any of its folders is inside this repository, another worktree of it or another clone pushed to the same address, including through links.

## Comparison

The measure is **unexplained dollars per company per month**: the sum over accounts of |our balance − QuickBooks − explained|. A posting in the wrong account shows in two accounts and counts twice. An explanation is an exact signed amount (debit positive), so one that is too small, too large or out of date leaves dollars unexplained. Explanations and imports never post to the journal and cannot be edited; they can be withdrawn or replaced.

QuickBooks shows income and expense from January 1 and moves earlier years to Retained Earnings, so our ledger is shown the same way. A company with earlier years needs its `retained_earnings` account role; until then the earlier years stay unexplained. A closing entry dated December 31 would make December differ from QuickBooks, which posts none.

The rules live in `supabase/migrations/0050_qb_compare.sql`. `close_check_quickbooks` gives the month-end close its answer.

## Running a rebuild

```
npx tsx scripts/rebuild/run.ts sample  --out /private/try --seed 1          # invented companies, to see the shapes
npx tsx scripts/rebuild/run.ts rebuild --data /private/papers-data --out /private/rebuilt
npx tsx scripts/rebuild/run.ts detect  --data /private/papers-data --books /private/qb-journals --out /private/findings
```

Keep the folders side by side, never one inside another:

```
/private/rebuild-work/
  data/       companies.json, facts/, papers/     (--data)
  out/        empty before each run               (--out)
  qb/         <company id>.csv journals           (--books)
/private/closed/                                  (--hidden, for whoever scores)
```

The data folder:

| Path | What it is |
|---|---|
| `companies.json` | The setup: companies, charts, which account each category uses, bank accounts, managers, loans, expected papers |
| `facts/**/*.json` | One file per paper, in the format below |
| `companies.json`, `leasing_commissions` | Optional: which categories are leasing commissions, the asset that holds them and the expense. Leave it out when the CPA's amortization already covers them |
| `papers/<document>` | Optional. The paper itself; when present and the facts file states a SHA-256, they must match |
| `resolutions.json` | Optional. Decisions on conflicts |

`detect` reads `<company id>.csv`: QuickBooks Desktop's Journal report with the columns Trans #, Type, Date, Num, Name, Memo, Account, Debit, Credit.

Output: `coverage.md` (start here), `ledger.json`, `trial-balances/<company>/<YYYY-MM>.csv`, `gaps.json`, `controls.json`, `payments-not-seen-at-bank.json`, `commissions-waiting.json`, `commissions-part-months.json`, `not-hashed.json`, `spreadsheet-papers.json`, `not-posted.json`, `not-used.json`, `conflicts.json`, `balance-checks.json`, `papers-refused.json`, `duplicate-papers.json`. A file in `facts/` whose name does not end in `.json` is listed as refused. Use an empty output folder for each run.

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

1. Every fact names its document, the same hash or address as its paper, and a `page` or a `section` (a heading or line, when the text came without pages), and quotes the text. **Every amount in a fact must be printed in its quote**, with cents, a dollar sign or a thousands comma, or the paper is refused. A bare `1043` is a check number, not $1,043. A "readable" paper with no facts is refused too.
2. Amounts are whole cents. Read what is printed. Never compute, round, net or fill in an amount.
3. Read every line. A statement's opening balance, lines and closing balance must add up, and the report says when they do not. Always include the closing balance. It must be dated the last day of the statement: a line after the last balance could be missing and nothing would show it.
4. `status`: `readable`, `partial` (say in `note` what could not be read) or `unreadable` (no facts). Do not guess at a smudged number; mark the paper partial.
5. `subject` is the bank account, loan or manager key from `companies.json`.
6. Leave out what is not printed. `manager_payment` needs no `vendor`; do not write "various".

### Papers that are not a dated statement in cents

| The paper | What to write |
|---|---|
| Has no file to hash, only a permanent address | `"source_uri": "https://..."` in place of `sha256`, on the paper and on each fact. Use an address that does not expire and holds no key. The report lists these as not hashed |
| Prints whole dollars | `"amounts": "whole_dollars"`. Amounts are still written in cents (`45000` for 450). Add `"rounding_cents": 100` if the report cuts cents off rather than rounding |
| Is a spreadsheet that shows 450.00 as 450 | `"amounts": "spreadsheet"`. The amounts are then taken as exact, on trust. The output lists every paper marked this way |
| Gives amounts for a month, with no dates | `"period": { "from": "2024-01-01", "to": "2024-01-31" }` in place of `date` |
| Covers one property | `"properties": ["east"]` on the paper, or `"property": "east"` on the facts, also when one report has a column for each. List the company's properties in `companies.json` |
| Is a year, year-to-date or trailing report | `"use": "control"`. The same manager facts with their `period`, or `control_total` for one account |
| Is a control report known to print more than it shows | `"prints": "profit_and_loss"` (every income and expense category) or a list of categories. A category it leaves out is then a zero. Without `prints`, nothing is said about what the report does not show |
| Is a second report by one manager for the same days, with other money on it | `"adds_to": "<id of the first report>"`. Both are used. Set it only when the papers show that the second does not repeat the first: two unmarked reports that differ are rivals, and neither is used |
| Comes from one of several managers who each have their own buildings | List them on the manager in `companies.json`: `"properties": [{ "key": "east", "from": "2022-01", "to": "2022-12" }]`. `from` and `to` are optional. Each manager is then asked only for its own buildings, in its own months, and a report for another building is refused |
| Is a closing line that covers two companies, with no split | `"shared_with": ["<other company>"]` on the `closing_line`. It is never posted. Both companies are told that the split is missing. If the other lines do not balance without it, the closing waits |

With `whole_dollars` or `spreadsheet`, a bare number counts only in the amount columns, the numbers that end the quote. A number at the front, or after a word such as Check, Unit or January, is still a label. A statement on which no amount shows cents and that does not say how it prints is refused, because it would otherwise pass as exact. A rate such as 8.00% does not count. Mark a report `spreadsheet` only when its amounts are known to be exact: the engine cannot check that. A bank statement cannot be in whole dollars.

| Paper kind | Fact types |
|---|---|
| `bank_statement` | `bank_balance` (opening, closing), `bank_transaction` (money in positive, out negative) |
| `manager_statement` (also a manager's profit and loss) | `manager_balance`, `manager_charge` (billed to tenants), `manager_receipt`, `manager_payment`, `manager_remittance` (positive to the owner, negative from the owner). Add `"paid_to": "member"` when the report says it went to a member and not to the company's bank |
| `loan_statement` | `loan_payment` (total, principal, interest, escrow, fees; must add up), `loan_balance` (principal, escrow, or both), `escrow_deposit`, `escrow_payment` |
| `amortization_schedule` | `scheduled_payment`: what was expected, not what was received |
| `closing_statement` | `closing_line`: one side of this company's entry. `cash` = money wired; `loan.<key>` and `escrow.<key>` = that loan. `closing_total`: the printed total of a side |
| `tax_bill`, `insurance_bill`, `invoice` | `bill`, with service dates when it covers a term |
| `lease` | `lease_charge` (monthly, billed on the 1st; a partial month is its own fact), `lease_deposit`, `lease_term` (the lease's own start and end dates), `lease_end` (the day a lease ended early: its later rent is not billed and what is left of its commission is expensed that day) |
| `deposit_detail` | `deposit_item`: the checks inside one bank deposit, sharing a `batch` |
| `owner_record` | `owner_record`: a distribution or contribution |
| `cpa_schedule` | `depreciation` (on a date, or in equal months), `cpa_line` (adjusting and year-end reclassification entries) |
| `tax_return` | `account_balance`, `control_total`, `depreciation` |
| `opening_balance` | `opening_line`, dated the day before `books_from` |

`account_balance` states what a paper prints for one account on a day, such as a year-end balance sheet. If one printed amount covers several accounts, list them all; only their sum is then checked. Set `with_income` when the year's income is already inside it, as in partners' capital on a return. It can also sit on a manager's or CPA's paper. Like `control_total`, it checks and never posts.

## How facts become entries

**A plug cannot be written.** An entry line holds no typed amount. It lists the facts it is made of and its amount is their plain sum; parts cannot be subtracted, so "whatever is left" has no way to be expressed. An amount can be used once as a debit and once as a credit. An entry whose cited amounts do not balance is refused, not completed. Accounts such as Suspense or Ask My Accountant are refused, and so is a bank rule that names nobody, such as `CHECK`. After the run a separate pass re-derives every line from the facts (`server/lib/rebuild/ledger.ts`).

| Situation | What is posted |
|---|---|
| Cash | Only what a bank statement line shows. Other papers say what it was for |
| Outside manager | Gross rents and each cost, in an account for the cash the manager holds. The remittance moves cash to the bank on the bank's date. Never the net as income |
| Bills | Accrual: on the bill date to payables, then paid. Cash: on the payment date. Bills for a term spread evenly for the categories listed in `spread_categories` (accrual only) |
| Rent | Accrual: what the manager billed, or the lease when no manager statement covers the month. Cash: when received |
| Amounts with no date | On the last day of the period. A period longer than a month cannot be posted |
| A cost with no payee | It pays the open invoices of that category when the amounts fit. If they do not and an invoice stays unpaid, the report asks whether the cost is in twice. The same is asked when the payee is named, and when a lender paid from escrow |
| Whole-dollar amounts | As printed. Next to an exact amount within the rounding, the exact one is posted |
| Several properties | One report each, added together. A report for all of them next to single ones is counted once. When a property has no report of its own, the one for all is used |
| Loan payment | Principal, interest, escrow and fees from the loan statement, on the bank's date |
| Payment to a member, stated by the manager | A distribution, from the report alone. An owner record of the same payment is not added to it |
| Payment to the company's bank, bank statement missing | To "Payments from manager not yet seen at the bank", so the manager's cash agrees. See below |
| Loan payment, statement missing | As the amortization schedule expected, when the amount is exactly the same, or is the schedule plus an escrow deposit from the lender's history. It is marked, and the month still lacks its statement |
| The mortgage, paid by the manager in one amount | Split by the loan's statement when there is one. Otherwise as the schedule expected, by the line due in the payment's own month, when the amount is the schedule's, alone or with an escrow deposit from the lender's history. The loan's month stays not proved. When an earlier line was never paid and could be the one, or no line fits, the payment is held and the lender's statement is asked for. It never goes whole to principal, unless the report itself splits it. The same holds for a payment from the company's bank, and a bank rule cannot send one to the loan |
| An invoice and a manager's report, or a lender's paper, that put one cost in two accounts | The books follow the invoice. Both papers are named as a conflict, and neither account is proved until someone decides (`keep_fact`: the invoice) or corrects the invoice's category |
| Escrow | Deposits with the lender are an asset. They become a cost, or settle the tax or insurance bill, when the lender's own paper shows the payment |
| Leasing commission | For a lease over 12 months: held as an asset and expensed evenly over the lease, catching up any months before it was paid. For a shorter one: expensed at once. It is for the term its invoice names (service dates), or the one that starts within a year either way, or the only one still to come, however far ahead a renewal was signed. A part-month at the start or end of the term counts as a full one; the output marks this as an assumption for the CPA. When the lease ends early (`lease_end`), what is left is expensed that day. Without the term, or without the tenant's name on the commission, it stays whole and the paper needed is named |
| Closing | Every stated line, once each wire is found on a bank statement or in an owner record. A refund to the buyer may arrive up to 120 days later. If the lines read do not balance nothing is posted, and the report says what an unread line must be. That is a check, not a fact |
| Loan payoff | The closing statement's line. The same payoff on the old lender's last statement is matched to it, not posted again |
| Money the bank takes back | A returned or corrected line undoes the earlier entry in full, so the rent or bill is open again. If two earlier lines fit, neither is chosen |
| Change of manager | Money one manager passes to the next, from both statements. It never reaches the bank |
| An account or manager that starts or ends inside a month | A first statement that opens at zero speaks for the days before it, and a last one that closes at zero for the days after it. Set `from` and `to` to those months. If either balance is not zero, the other days need a paper |
| Loan statements that run from, say, the 21st to the 20th | Days no statement covers need the next balance the lender prints to agree with the books. Otherwise the month lacks that statement |
| Change of bank | A closing withdrawal and an opening deposit of the same amount are one transfer |
| Remittance, manager's statement missing | From the manager's account to the bank, marked. What the manager collected and spent stays unknown |
| Depreciation, reclassifications | As the CPA states them |
| Between companies | Both sides from both statements. If the other company's statement is missing, one side is posted and marked. If it is there and does not show the transfer, neither is |

A payment is matched by exact amount, a date window and the name in the bank description. On the cash basis, when it fits more than one set of bills for different costs, it is not posted: the report names each set. An invoice number on the bank line decides, as a whole number only. As many equal payments in one month as there are bills need no decision. On the cash basis, a payment that fits two bills of one vendor for different costs is not posted unless the bank line prints the invoice number. On either basis, a line that prints the number of an invoice nobody read is not given to another one. An unnamed check is matched only when one vendor and account could explain it, and is marked "amount and date only". If two papers could explain a line, it is not posted.

**Payments not yet seen at the bank.** This account is not a place for differences. It takes only amounts a manager's report states as sent to the owner or received from the owner, one entry per payment, and the ledger check refuses anything else, a CPA entry included. It is used only while a bank statement is missing; if the statement is here and does not show the payment, nothing is posted and the disagreement is reported. Each payment is listed with its paper in `coverage.md` and `payments-not-seen-at-bank.json`. The balance is always NOT PROVED and names the statement it needs. While such a payment may still have been on its way, the manager's own balance is not proved either, even where it agrees with the report. When the report does not say who was paid (`paid_to`), the company's bank is assumed, and the ledger entry, the trial balance and `coverage.md` say that it is an assumption. When that statement arrives and shows the money, the next run posts the payment straight to the bank. The setup adds the account when a company has a manager; name your own with the `manager_clearing` role.

**Conflicts** keep both papers and quote both. Two amounts for one invoice, two versions of a manager statement, two splits of a loan payment, two sets of opening balances and two lease papers for the same months are not posted until someone decides. When a second paper seems to repeat a bill, an owner's record, a closing, a deposit slip, a CPA entry or depreciation, the first is used and the second waits; resolve it with no `keep_fact` if both are real. To decide, add to `resolutions.json`:

```json
[{ "conflict": "<id from conflicts.json>", "keep_fact": "<fact id>", "reason": "The manager reissued it on Feb 9", "decided_by": "pat" }]
```

**Coverage.** A company-month is complete only when every expected paper is there and readable, everything on them is posted, no conflict is open and every printed balance agrees. 

| State | Meaning |
|---|---|
| complete | Every paper is here and posted, and so is everything before it |
| carried | This month's own papers are all here and posted, but an earlier gap is still in its balances |
| incomplete | A paper of this month is missing, refused, unreadable or in doubt |

**Three grades.** Each company-month also gets one of these, and the summary counts them apart:

| Grade | Meaning |
|---|---|
| Tied to the cent | Complete, every printed balance agrees to the cent, and no amount in its balances is rounded |
| Tied to the dollar | Complete, and some amounts came from whole-dollar papers. Once one is in the books, no later month of that company is to the cent |
| Not proved | Everything else, including a carried month and a month for which the setup lists no bank account, manager or loan |

**What checked each balance.** A tied month can still hold accounts no paper states. Each trial balance has a Proof column that says, for every account, which paper states its balance ("to the cent", or "to the dollar" and within how much), or **NOT PROVED** and why. An account is proved by a statement's own balance, by an `account_balance` on that day, or for income and expense by a control total for the year so far. A total for some of the properties proves nothing about the others, and a manager's total proves an account only when nothing else is missing that month, because it leaves out what the company paid itself. Money a manager holds is not proved while no report states a balance. A balance printed later, or on the year report, proves the months before it when their lines lead to it. The TOTAL line counts what is not proved.

A manager's report knows only what went through that manager. While bank statements are missing, a cost it agrees with is still not proved, because the company may have paid more itself. If a document says everything goes through the manager, set `handles_all` on the manager with that document and the reason.

A balance that is off by the same amount as before is one difference, not a new one each time. If the books have no opening balance for the account, the report says that is the likely reason. What moved since then agrees.

A schedule's expected balance is shown beside the loan and never proves it.

**Rounding.** One whole-dollar amount can be off by 50 cents. Different amounts do not all lean one way, so 100 of them allow $15, not $50; the same rent printed every month leans the same way every time, so repeats add up in full. A report that cuts cents off is always short, by about 50 cents an amount, so that half adds up too. Each printed balance is compared with the one before it, so an error cannot hide inside years of allowance, and with everything since the books began, so a small error repeated every month cannot either. What cannot be seen is one misread of a dollar or two on a whole-dollar report: it fits inside the rounding of that month's balance (about $3 with five amounts). When a balance is rounded, what it still needs is given as "about".

**Control papers.** A year or trailing report is compared with the months, category by category (`controls.json`). If months are missing it says what they must total together. That total is given as an exact amount only when every other month's own balances prove it was read in full, and no category of the report is smaller than the months already read: that shows a month was misread. How it splits between the months stays not known. A category the report does not show is compared only when `prints` says it would show it. Several lines of a report for one account are added before they are compared. A report for one property is compared only when the monthly papers say which property each amount is for. If no month is missing and the total differs, every month of the period is not proved until someone finds the wrong amount or resolves the conflict. A report for all properties that is larger than the single ones is a conflict too, and names the property with no report. When it adds up to the single ones it is set aside as a repeat; an `account_balance` on it is still checked.

**Gaps.** `gaps.json` and `coverage.md` list each missing or conflicting paper once, a run of the same missing statement as one item, with the accounts it can change and, where a paper prints it, the exact amount the books still need. A later statement restates its own balance, so after one missing bank statement the cash amount is known again from the next one. An amount is given as exact only when nothing else on that account is rounded or on its way between the manager and the bank; otherwise it says "about". A printed balance can itself be misread. When the next statement opens where the lines lead, the report says the first balance may be misread and asks for no amount. When a balance is printed once and nothing confirms it, the amount is "about". When the lines of an opening sheet, a CPA entry or a closing do not add up, the amount they are short is given. The other amounts on it are "about", because any one of them may be the misread one. When a manager's report does not add up and the bank shows, or could hide, a payment from that manager soon after, no amount is given: that payment may be the line not read. An amount counted back from a later balance, over lines no earlier balance leads into, is "about": after a missing loan statement that is the missing month's own amount, and from the next balance the lender prints it is exact. Nothing in a gap is posted, and the other side of an unknown amount is never worked out as what is left: it says "not known".

A gap also appears for papers nobody listed as expected but whose absence shows: opening balances when a statement starts above zero, a year of depreciation for a company with a building, a lease for a tenant who pays, a bill the lender paid, a vendor that billed six months running and then did not, a tenant that keeps paying more than its lease says, a lender's escrow history missing for one year only, and a payment near the start of a lease whose commission was not read.

`not-used.json` accounts for every other fact, with the reason. Look there for papers dated outside the books: often a misread year.

## Detectors

They run on any books: the app's ledger (QuickBooks compare → Possible errors), a rebuilt ledger or an imported QuickBooks journal. Each finding names its entries, amount, confidence and a balanced correcting entry for approval, or the paper needed to write one. Nothing is applied. Confidence is how strong the rule is, not a measured probability.

Distributions in expense; deposits in income; loan payments in operating costs; capital work in expense; bills booked twice; transfers between companies booked on one side or as income; months missing a recurring item; a manager's statement that disagrees with the books (needs papers, so it runs only from the command line). When one entry is the whole difference, that finding names it.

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

`--hidden` holds `<company id>/<YYYY-MM>.csv` (Account, Debit, Credit, TOTAL) and, for findings, `errors.json`. `run.ts sample` writes an example of every file. Keep it apart from the engine's folders; the scorer refuses otherwise. With `--gaps`, months are split into tied to the cent, tied to the dollar (within the rounding the rebuild states, and never more than $50 on one account) and not tied, and claims that are wrong are counted. A match within rounding, or a month that rests on whole-dollar papers, never counts as tied to the cent, even when the cents happen to agree, and an amount that is right only within rounding never counts as explained to the cent. Every single balance marked proved is checked too, in tied months and in the others. Months that do not tie are split into explained to the cent, explained by a named paper with some amounts not known, and not explained. A wrong stated amount counts as not explained. Scoring the same hidden books again and again while changing the engine is tuning on them.

## Results on invented companies

`scripts/rebuild/generator.ts` invents companies, their papers, their true books and closed books with planted errors and look-alikes. One manager in five pays the members itself. `scripts/rebuild/reports.ts` turns most of the cash-basis managers' statements into the reports managers really send: whole dollars, one amount per category, no payee or date, an address in place of a file, sometimes one report per property, cash printed only on the year report, and a year report on top. `scripts/rebuild/extras.ts` then gives about half the companies a leasing commission, and half of those with an escrow account the lender's escrow history; half of the latter have no loan statement at all, only the amortization schedule. Each column below is 40 portfolios on seeds never looked at (`evaluate.ts --held-out`, seeds 33101-33140, and 33001-33040 with `--reports`), run once on frozen code after the fourth reading. The engine of the fifth reading gives the same figures on them.

| Every paper present | Statements in cents | Managers' reports |
|---|---|---|
| Company-months tied to the cent | 5,688 of 5,688 | 4,577 of 5,652 |
| Tied to the dollar | 0 | 980 |
| Not tied | 0 | 95 |
| What the engine says: to the cent / to the dollar / not proved | 5,256 / 0 / 432 | 4,080 / 592 / 980 |
| Of those claims, wrong | 0 | 0 |
| Single balances marked proved / of those, wrong | 14,654 / 0 | 14,910 / 0 |

A manager who sends only a profit and loss is never proved, right or not: nothing on paper states the cash it holds. Nor is a loan known only by its schedule. On earlier seeds (18101-18140) that was 585 of the 589 months not proved with every paper present; the other 4 were a vendor that billed six months running and then stopped.

About 5% of papers are then missing, unreadable, misread or duplicated, and one company in four loses its opening sheet or a line of it. In the second column one company in three also loses 6 to 17 bank statements in a row.

| Papers missing or damaged | Statements in cents | Managers' reports |
|---|---|---|
| Tied to the cent / to the dollar | 745 / 0 of 5,688 | 530 / 127 of 5,652 |
| Not tied, stated amounts explain every cent | 2 of 4,943 | 11 of 4,995 |
| Not tied, every wrong account has a named paper, some amounts not known | 4,931 of 4,943 | 4,984 of 4,995 |
| Not tied and not explained | 10 of 4,943 | 0 of 4,995 |
| Months called tied that were not | 0 | 0 |
| Single balances marked proved / of those, wrong | 3,836 / 0 | 3,317 / 0 |
| Accounts named as affected that really were | 40% | 39% |
| Dollars of difference whose exact amount is stated | 23% | 22% |
| Tied months that were doubted | 237 | 155 |
| Planted errors found / false alarms | 1,646 of 1,647 / 0 | 1,554 of 1,554 / 0 |

The 10 are one lender's fee that only a missing manager's report held; see "Not handled". The share of dollars given as exact fell from about half before the third review. Nearly all of the fall is the lines of an opening sheet that does not add up, which are now "about": in 24 portfolios looked at one by one, almost every such amount was right, but nothing on paper says which line of the sheet was misread.

These are the runs on new seeds. Each showed something, which was then fixed, so its seeds count as tuning seeds:

| Seeds | Not explained, cents / reports | What it showed |
|---|---|---|
| 14101-14140 / 14001-14040 | 32 of 4,698 / 23 of 4,920 | A lease charge, a lost commission and a lender's fee that nothing named |
| 15101-15140 / 15001-15040 | 34 of 4,748 / 2 of 5,211 | An escrow history taken as if it showed the loan; an exact amount from a closing with a line missing |
| 16101-16140 / 16001-16040 | 0 of 4,952 / 41 of 5,100 | 3 balances wrongly marked proved: an old balance carried forward by the lines read |
| 17101-17140 / 17001-17040 | 1 of 5,190 / 12 of 5,145 | A cash receipt that was not what the lease charges, still called tied |
| 18101-18140 / 18001-18040 | 0 of 4,988 / 1 of 5,332 | The last run before the third review |
| 23101-23140 / 23001-23040 | 40 of 4,853 / 21 of 4,703 | A skipped commission payment; rent nobody billed while bank statements are missing; an exact amount counted back over a skipped line |
| 25101-25140 / 25001-25040 | 0 of 4,773 / 0 of 5,073 | Nothing. The third reviewer's own papers, damaged two at a time, showed a closing posted twice |
| 26101-26140 / 26001-26040 | 0 of 4,750 / 0 of 5,006 | Nothing. The same papers showed an exact amount in retained earnings that was not |
| 27101-27140 / 27001-27040 | 3 of 4,617 / 8 of 5,343 | Bank fees and grounds costs only lost papers held. The same papers showed a payoff called proved |
| 28101-28140 / 28001-28040 | 3 of 4,862 / 2 of 4,817 | The same. The third reviewer's papers showed a manager's cash called proved a week early |
| 29101-29140 / 29001-29040 | 0 of 5,080 / 0 of 4,894 | Nothing. Reading the code then showed four ways a month could be called tied that was not |
| 31101-31140 / 31001-31040 | 2 of 4,950 / 36 of 5,153 | Two lines skipped on one opening sheet; an unreadable invoice of a kind no other bill has; a lease charge missing from the start |

| 33101-33140 / 33001-33040 | 10 of 4,943 / 0 of 4,995 | The table above |
| 30101-30140 / 30001-30040 | 5 of 5,364 / 30 of 5,013 | A lender's fee only a lost report held; a leasing commission whose invoice cannot be read and whose bank statement is missing |
| 32101-32140 / 32001-32040 | 3 of 4,728 / 36 of 4,978 | The same two. Left for later: no account is named, and no month is called tied |
| 34101-34140 / 34001-34040 | 1 of 4,936 / 0 of 4,875 | The last run, on the engine as frozen. Of its claims with every paper present (5,232 to the cent; 3,570 and 923 to the dollar) and with papers damaged, none is wrong; nor is any of 37,672 balances marked proved |

Expect the next new shape of paper to show something again.

"Explained" means the output names the paper and the accounts, not that the amount is known. A missing paper is named with every account it could change, so more than half of the accounts named turn out to be right. A missing bank statement does not name every cost account of a company with a manager.

These figures show that the engine follows its rules on invented papers. The same author wrote the rules and the generator.

A reviewer also wrote papers for three companies by hand, without reading the generator (`tests/fixtures/rebuild-hand-papers.ts`). The engine first tied 29 of their 57 company-months and called 9 wrong months complete; after fixes it ties all 57. With each of the 206 papers removed in turn, 1 of 1,949 untied months was not explained. Those papers were then used to fix the engine, so they are no longer an independent test.

A second reviewer wrote papers for one more company from this page (`tests/fixtures/rebuild-review-papers.ts`). They showed 13 ways the engine could claim or state too much and 8 kinds of ordinary paperwork it refused, all invisible to the figures above. `tests/lib/rebuild-review-mistakes.test.ts` then damages one paper at a time in every simple way and compares each claim with books worked out apart. No month was called tied to the cent wrongly.

A third reviewer wrote papers for three more companies (`tests/fixtures/rebuild-third-papers.ts`), with shapes the generator never makes: a manager who leaves on the 15th, two managers at once, a sale and a refinance in mid-month, two bank accounts, lender statements that do not follow the month. Every month tied except those after the manager's change. Damaging one paper at a time then showed 6 kinds of month called tied that were not and 5 kinds of wrong exact amount, now fixed (`tests/lib/rebuild-third-review.test.ts`).

A fourth reading compared about 24,000 damaged sets of the third reviewer's papers with the true books and tried shapes by hand. It found seven more kinds of month called tied that were not (`tests/lib/rebuild-fourth-review.test.ts`), most of them on the cash basis: one payment that fits several sets of bills.

A fifth reading wrote papers for one more company (`skua`, in the third reviewer's file): three buildings and two managers, one vendor with two kinds of bill for one amount, a mortgage the manager pays, commissions with part-months, an early end and a renewal. With every paper present, 16 of its 18 months on the accrual basis were first called tied and were not: one manager's payment settled the other's bill. Damaging the papers showed the rest of `tests/lib/rebuild-fifth-review.test.ts`.

The shapes above came from a first run on real papers. The papers that test them (`tests/fixtures/rebuild-report-papers.ts`) are invented.

Expect real papers, with stranger names and layouts, to do worse. Expect the first real run to be mostly a list of missing papers and account choices.

## Not handled

- A misread of $1 to $3 on a whole-dollar report cannot be seen. It fits inside the rounding.
- `amounts: "spreadsheet"` is taken on trust. `coverage.md` and `spreadsheet-papers.json` list every paper marked that way.
- On the accrual basis, a bill nobody has, paid on a bank statement nobody has, is named from the month of the payment. The month of the bill itself may show nothing.
- A cost of a kind that only the lost papers held, such as the one tax return a missing manager's report paid for, has no account named for it. The missing report is named.
- An amount only one paper states, such as a year's depreciation or what a manager billed a tenant whose lease nobody has, can be misread and nothing will show it. The month is still tied; the account itself is marked NOT PROVED.
- What only one paper says and no amount confirms is taken as read: the category on an invoice, the dates of a lease, the day a lease ended early. If the paper is missing or misread, the month can still be called tied. The accounts are marked NOT PROVED.
- Two misreads of exactly the same amount can confirm each other. A year report's total that was itself misread gives the missing month's amount wrong.
- When a manager or a bank account begins or ends in mid-month with nothing in it, its statement is taken to speak for the rest of that month if the month beside it has a full statement. The setup counts in months, so a last short report that is missing would not show.
- A bill with no printed number can be taken as the one a bank line's invoice number names, and a line that names two invoices as one of them, when the amount is the bill's to the cent.
- A bank line whose invoice number is the start of a longer bill number is still given to that bill, since banks cut long lines off: "INV 1043" and bill 10432, "INV 2023" and bill 20230107. So is a number that shares nothing with the bill's when it is a letter and one digit ("INV B7" and bill A6), or when the line does not say "invoice" ("# 1044" and bill 1043). The amount must be the bill's.
- A loan's exact gap leaves out the principal of a payment that is held when the loan's opening balance is also off.
- One tenant's charge misread in one month and skipped in the next: the months after both can be called tied while receivables and rent are off. Either one alone is found. The accounts are marked NOT PROVED.
- A mortgage payment the manager sends at month end and the lender posts early the next month, when the two papers split it differently: the month is not proved, but the exact correction it gives for the loan can be wrong. Check it against both papers before using it.
- One interest line for two mortgages, or one payment's principal and interest printed on different days: the books are right and the month is not proved, but interest that is already in the books is listed as missing.
- A report that splits a loan payment differently from the lender's schedule, with no lender's statement there, is posted as the report prints it, with no conflict. Compare the two by hand.
- A loan known only by its schedule is never proved, even when a balance the lender prints later agrees with it.
- When a second report (`adds_to`) changes the closing balance the first one prints, the two disagree and the month is not proved until a later balance settles it.
- A manager's report on the accrual basis: its costs are not payments, and there is no fact for them.
- Group totals and net income on a report are not checked against its lines.
- A loan or closing paper in whole dollars does not post, because its parts cannot equal the exact bank line.
- Partial months, percentage rent and annual CAM reconciliations are not computed; give them as their own facts.
- Accrued interest at month end is not recorded unless a CPA entry states it.
- A sale is posted as the closing statement states it; removing cost and depreciation needs a CPA entry.
- A manager's payment with no invoice is a cost on the payment date; on the accrual basis the bill may belong to an earlier month.
- A bank payment covering part of a bill, or two vendors at once, is left unposted.
- A repayment between companies is recorded gross in due from and due to, unless both roles use one account.
