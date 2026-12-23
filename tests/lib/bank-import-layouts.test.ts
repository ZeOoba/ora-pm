// Independent review: files written in the layouts US banks publish, each with something awkward in it.
// The rule under test: no line is lost, doubled or given the wrong sign unless the page says so or asks.
import { describe, expect, it } from 'vitest'
import { maskNumbers, parseBankAmount, planImport, readCsvStatement, readOfxStatement, readStatement, type ExistingLine, type StatementLine } from '../../server/lib/bank-import'
import { decodeStatement } from '../../src/pages/banking/banking-helpers'

const pairs = (f: { lines: StatementLine[] }) => f.lines.map((l) => [l.posted_date, l.amount_cents])
const saveOf = (f: ReturnType<typeof readCsvStatement>) => ({ signature: f.csv!.signature, mapping: f.csv!.mapping })

const CHASE = `Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #
CREDIT,01/31/2026,"ORIG CO NAME:HARBOR TILE, LLC ORIG ID:9000001",4200.00,ACH_CREDIT,11180.00,,
CHECK,01/20/2026,"CHECK 1043 ",-820.00,CHECK_PAID,6980.00,1043,
DSLIP,01/12/2026,"DEPOSIT ID NUMBER 555123",2800.00,CHECK_DEPOSIT,7800.00,,
DEBIT,01/05/2026,"Online Transfer to CHK",-1000.00,ACCT_XFER,5000.00,,
`
const BOFA = (extra = '') => `Description,,Summary Amt.
Beginning balance as of 01/01/2026,,"5,000.00"
${extra}Total credits,,"2,800.00"
Total debits,,"-1,820.00"
Ending balance as of 01/31/2026,,"5,980.00"

Date,Description,Amount,Running Bal.
01/01/2026,Beginning balance as of 01/01/2026,,"5,000.00"
01/05/2026,"SMITH, JONES & CO DES:RENT","2,800.00","7,800.00"
01/12/2026,"CITY WATER DES:UTIL","-1,000.00","6,800.00"
01/20/2026,"Check 1043","-820.00","5,980.00"
`

describe('layouts of large US banks', () => {
  it('Chase: signed amounts, a type column, a trailing comma, newest first', () => {
    const f = readCsvStatement(CHASE)
    expect([f.errors, f.questions]).toEqual([[], []])
    expect(pairs(f)).toEqual([['2026-01-31', 420000], ['2026-01-20', -82000], ['2026-01-12', 280000], ['2026-01-05', -100000]])
    expect(f.lines[1].check_number).toBe('1043')
  })
  it('Bank of America: summary rows, then a balance row with no amount, which still proves the signs', () => {
    const f = readCsvStatement(BOFA())
    expect([f.errors, f.questions]).toEqual([[], []])
    expect(pairs(f)).toEqual([['2026-01-05', 280000], ['2026-01-12', -100000], ['2026-01-20', -82000]])
    expect([f.ending_balance_cents, f.ending_balance_date]).toEqual([598000, '2026-01-20'])
  })
  it('a saved layout does not lose lines when the next file has fewer title rows', () => {
    const first = readCsvStatement(BOFA('Account opened 2019,,\n'))
    const next = readCsvStatement(BOFA(), { saved: saveOf(first) })
    expect(pairs(next)).toEqual([['2026-01-05', 280000], ['2026-01-12', -100000], ['2026-01-20', -82000]])
    const short = BOFA().replace(/^01\/01.*\n/m, '')
    expect(readCsvStatement(short, { saved: saveOf(first) }).lines).toHaveLength(3)
  })
  it('Capital One: an account column and a type word; the file of another account is refused', () => {
    const file = (acct: string) => `Account Number,Transaction Description,Transaction Date,Transaction Type,Transaction Amount,Balance
${acct},Deposit from HARBOR TILE,01/15/26,Credit,2800.00,7800.00
4321,Withdrawal to CITY WATER,01/05/26,Debit,1000.00,5000.00
`
    const ok = readCsvStatement(file('4321'), { last4: '4321' })
    expect([ok.errors, ok.questions, pairs(ok)]).toEqual([[], [], [['2026-01-15', 280000], ['2026-01-05', -100000]]])
    expect(readCsvStatement(file('9876'), { last4: '4321' }).errors[0]).toMatch(/ending 9876/)
    expect(readStatement('Account Number: 000111229876\nDate,Description,Amount\n01/05/2026,DEPOSIT,5.00\n01/06/2026,FEE,-5.00', { last4: '4321' }).errors[0]).toMatch(/ending 9876/)
  })
  it('type words that say more than debit or credit are never guessed at', () => {
    const file = (a: string, b: string) => `Date,Description,Type,Amount\n01/05/2026,ONE,${a},10.00\n01/06/2026,TWO,${b},20.00`
    expect(pairs(readCsvStatement(file('Check Deposit', 'ACH_DEBIT')))).toEqual([['2026-01-05', 1000], ['2026-01-06', -2000]])
    for (const odd of ['Credit Card Payment', 'Fee Reversal', 'Debit Return', 'Deposit Correction']) {
      const f = readCsvStatement(file(odd, 'Debit'))
      expect(f.questions.length + f.errors.length, odd).toBeGreaterThan(0)
    }
  })
  it('a refund inside the money out column is not turned into a withdrawal', () => {
    const f = readCsvStatement('Date,Description,Debit,Credit\n01/05/2026,FEE,25.00,\n01/06/2026,FEE REFUND,-25.00,\n01/07/2026,DEPOSIT,,90.00')
    expect(f.errors.length + f.questions.length).toBeGreaterThan(0)
  })
  it('an unquoted thousands comma moves the columns, so the row is refused, not read as one dollar', () => {
    const f = readCsvStatement('Date,Description,Amount,Balance\n01/05/2026,DEPOSIT,1,234.56,9000.00\n01/06/2026,FEE,-5.00,8995.00')
    expect(f.errors[0]).toMatch(/Row 2/)
  })
  it('mixed signs alone do not prove which way is in', () => {
    expect(readCsvStatement('Date,Description,Amount\n01/05/2026,CITY WATER BILL PAYMENT,120.00\n01/06/2026,DEPOSIT,-900.00').questions.length).toBeGreaterThan(0)
    expect(readCsvStatement('Date,Description,Amount\n01/05/2026,HARBOR,120.00\n01/06/2026,ACORN,-900.00').questions.length).toBeGreaterThan(0)
    expect(readCsvStatement('Date,Description,Amount\n01/05/2026,CITY WATER BILL PAYMENT,-120.00\n01/06/2026,DEPOSIT,900.00').questions).toEqual([])
  })
  it('payments that failed, were declined or have not posted are left out and listed', () => {
    const f = readCsvStatement('Date,Description,Amount,Transaction Status\n01/05/2026,WIRE OUT,-10.00,Sent\n01/06/2026,WIRE OUT,-20.00,Failed\n01/07/2026,CARD,-30.00,Declined\nPending,CARD DEPOSIT,40.00,')
    expect(pairs(f)).toEqual([['2026-01-05', -1000]])
    expect([f.errors, f.skipped.length]).toEqual([[], 3])
  })
  it('an amount with no date is pointed out when it is not a total', () => {
    const f = readCsvStatement('Date,Description,Amount\n01/05/2026,CHECK 12,-10.00\n,CHECK 13,-20.00\n,Total,-30.00')
    expect(f.warnings.filter((w) => /no date/.test(w))).toHaveLength(1)
  })
  it('dates without a year stop the import', () => {
    expect(readCsvStatement('Date,Description,Amount\n01/05,DEPOSIT,10.00\n01/06,FEE,-20.00')).toMatchObject({ lines: [], errors: [expect.stringMatching(/not a date/), expect.anything()] })
  })
  it('a minus sign and DR together are not read as money in', () => { expect([parseBankAmount('-5.00 DR'), parseBankAmount('(5.00) DR'), parseBankAmount('-5.00 CR')]).toEqual([null, null, null]) })
  it('UTF-16 and UTF-8 files with byte order marks read the same', () => {
    const le = new Uint8Array(2 + CHASE.length * 2); le.set([0xff, 0xfe]); [...CHASE].forEach((ch, i) => { le[2 + i * 2] = ch.charCodeAt(0) })
    const be = new Uint8Array(2 + CHASE.length * 2); be.set([0xfe, 0xff]); [...CHASE].forEach((ch, i) => { be[3 + i * 2] = ch.charCodeAt(0) })
    const bare = le.slice(2)
    for (const b of [le, be, bare, new TextEncoder().encode(`\uFEFF${CHASE}`)]) expect(pairs(readCsvStatement(decodeStatement(b.buffer as ArrayBuffer)))).toEqual(pairs(readCsvStatement(CHASE)))
  })
})

const ofx = (trns: string) => `OFXHEADER:100\r\nDATA:OFXSGML\r\nVERSION:102\r\n\r\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>1<ACCTID>00004321</BANKACCTFROM><BANKTRANLIST>${trns}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`
const T = (d: string, a: string, id: string, more = '') => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${d}<TRNAMT>${a}<FITID>${id}<NAME>MONTHLY FEE${more}</STMTTRN>`
describe('odd OFX', () => {
  it('OFX 2.x with an XML header, attributes in the preamble and indented tags', () => {
    const f = readStatement(`<?xml version="1.0"?>\n<?OFX OFXHEADER="200" VERSION="211" SECURITY="NONE"?>\n<OFX>\n <STMTRS>\n  <CURDEF>USD</CURDEF>\n  <ACCTID>4321</ACCTID>\n  <BANKTRANLIST>\n   <STMTTRN>\n    <DTPOSTED>20260105</DTPOSTED>\n    <TRNAMT> -15.00 </TRNAMT>\n    <FITID>1</FITID>\n    <NAME>A &amp; B</NAME>\n   </STMTTRN>\n  </BANKTRANLIST>\n </STMTRS>\n</OFX>`, { last4: '4321' })
    expect([f.errors, pairs(f), f.lines[0].description]).toEqual([[], [['2026-01-05', -1500]], 'A & B'])
  })
  it('a correction of an earlier transaction is not added beside it', () => {
    expect(readOfxStatement(ofx(T('20260105', '-15.00', '1', '<CORRECTFITID>0<CORRECTACTION>REPLACE')), '4321').errors[0]).toMatch(/correct/)
  })
})

const ctx = { openingDate: '2025-12-31', frozenThrough: null, today: '2026-12-31' }
const L = (index: number, posted_date: string, amount_cents: number, description: string, bank_ref: string | null): StatementLine => ({ index, posted_date, amount_cents, description, check_number: null, bank_ref })
const E = (l: StatementLine, id: string): ExistingLine => ({ id, posted_date: l.posted_date, amount_cents: l.amount_cents, description: l.description, check_number: null, bank_ref: l.bank_ref })
describe('bank ids that repeat', () => {
  it('numbered from 1 in every file: next month\'s fee is not dropped as already here', () => {
    const jan = [L(0, '2026-01-05', 280000, 'RENT', '1'), L(1, '2026-01-31', -1500, 'FEE', '2')]
    const p = planImport([L(0, '2026-02-05', 280000, 'RENT', '1'), L(1, '2026-02-28', -1500, 'FEE', '2')], jan.map((l, i) => E(l, `e${i}`)), ctx)
    expect(p.lines.every((l) => l.status !== 'already_imported')).toBe(true)
    expect(p.lines.every((l) => l.status === 'new' || p.undecided > 0)).toBe(true)
  })
  it('the same id on every line is no id at all', () => {
    const jan = [L(0, '2026-01-30', -1500, 'WIRE FEE A', '0'), L(1, '2026-01-31', -900, 'X', '0')]
    const p = planImport([L(0, '2026-02-01', -1500, 'WIRE FEE B', '0'), L(1, '2026-02-02', -700, 'Y', '0')], jan.map((l, i) => E(l, `e${i}`)), ctx)
    expect(p.lines[0].status).not.toBe('already_imported')
  })
  it('importing the same file twice, twins included, adds nothing and asks nothing', () => {
    const file = [L(0, '2026-01-05', -1500, 'FEE', 'a'), L(1, '2026-01-05', -1500, 'FEE', 'a')]
    const p = planImport(file, file.map((l, i) => E(l, `e${i}`)), ctx)
    expect(p.lines.map((l) => l.status)).toEqual(['already_imported', 'already_imported'])
  })
})

describe('account numbers', () => {
  it('spaces and hyphens do not hide an account number, and a label gives away a short one', () => {
    expect(maskNumbers('ACCT 4111 1111 1111 1234 X')).not.toMatch(/1111/)
    expect(maskNumbers('TO 12-3456-7890')).toBe('TO x7890')
    expect(maskNumbers('TRANSFER TO ACCT# 1234567')).toBe('TRANSFER TO ACCT# x4567')
    expect(maskNumbers('PAID 01/15/2026 CHECK 1043 INV 20261')).toBe('PAID 01/15/2026 CHECK 1043 INV 20261')
  })
  it('an error message never repeats one', () => {
    const f = readCsvStatement('Date,Description,Amount\n01/05/2026,DEPOSIT,000-123456789\n01/06/2026,FEE,-1.00')
    expect(f.errors[0]).toMatch(/not an amount/)
    expect(JSON.stringify(f)).not.toMatch(/12345/)
  })
})

describe('random layouts', () => {
  it('a file is read exactly right, or the page asks or refuses', () => {
    let seed = 7
    const r = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)]
    const cell = (s: string) => (/[",]/.test(s) || r() < 0.3 ? `"${s.replace(/"/g, '""')}"` : s)
    let silent = 0
    for (let k = 0; k < 3000; k++) {
      const n = 2 + Math.floor(r() * 9)
      const month = 1 + Math.floor(r() * 12)
      let bal = Math.floor(r() * 5e6)
      const comma = r() < 0.5
      const show = (c: number) => { const s = (Math.abs(c) / 100).toFixed(2); return comma ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : s }
      const truth = Array.from({ length: n }, () => ({ d: 1 + Math.floor(r() * 28), c: (r() < 0.5 ? 1 : -1) * (1 + Math.floor(r() * 900000)) })).sort((a, b) => a.d - b.d)
        .map((t) => { bal += t.c; return { ...t, bal, text: t.c > 0 ? pick(['DEPOSIT', 'HARBOR TILE, LLC', 'WIRE "A"']) : pick(['CHECK 1043', 'CITY WATER', 'FEE']) } })
      const [kind, withBal, flip, status, newest] = [pick(['signed', 'two', 'type']), r() < 0.5, r() < 0.2, r() < 0.2, r() < 0.5]
      const head = ['Posting Date', 'Description', ...(kind === 'two' ? ['Withdrawals', 'Deposits'] : kind === 'type' ? ['Amount', 'Type'] : ['Amount']), ...(withBal ? ['Balance'] : []), ...(status ? ['Status'] : [])]
      const day = (d: number) => (month % 2 ? `${String(month).padStart(2, '0')}/${String(d).padStart(2, '0')}/2026` : `2026-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`)
      const neg = pick([(s: string) => `-${s}`, (s: string) => `(${s})`, (s: string) => `-$${s}`, (s: string) => `${s}-`])
      const signed = (c: number) => (c < 0 ? neg(show(c)) : show(c))
      const rows = truth.map((t) => [day(t.d), t.text, ...(kind === 'two' ? (t.c < 0 ? [flip ? neg(show(t.c)) : show(t.c), ''] : ['', show(t.c)]) : kind === 'type' ? [show(t.c), t.c < 0 ? 'DEBIT' : 'CREDIT'] : [signed(flip ? -t.c : t.c)]), ...(withBal ? [signed(t.bal)] : []), ...(status ? ['Posted'] : [])])
      if (newest) rows.reverse()
      const text = [...Array.from({ length: Math.floor(r() * 4) }, (_, i) => `Title ${i}`), ...[head, ...rows].map((x) => x.map(cell).join(','))].join(pick(['\n', '\r\n']))
      const f = readCsvStatement(text, { last4: '4321' })
      if (f.errors.length || f.questions.length) continue
      silent++
      const want = truth.map((t) => `2026-${String(month).padStart(2, '0')}-${String(t.d).padStart(2, '0')} ${t.c}`).sort()
      expect(f.lines.map((l) => `${l.posted_date} ${l.amount_cents}`).sort(), text).toEqual(want)
    }
    expect(silent).toBeGreaterThan(1500)
  })
})
