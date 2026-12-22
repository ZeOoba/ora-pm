import { describe, expect, it } from 'vitest'
import { checkNumberIn, hashRefs, maskNumbers, parseBankAmount, parseBankDate, planImport, readCsvStatement, readOfxStatement, readStatement, type ExistingLine, type StatementLine } from '../../server/lib/bank-import'
import { rng } from '../fixtures/bank-year'

const pairs = (f: { lines: StatementLine[] }) => f.lines.map((l) => [l.posted_date, l.amount_cents, l.description])

describe('cells', () => {
  it.each([['1,234.56', 123456], ['$1,234.56', 123456], ['-$5', -500], ['($12.50)', -1250], ['12.50-', -1250], ['12.50 DR', -1250], ['12.50 CR', 1250], ['+7.1', 710], ['.99', 99], ['0.00', 0],
    ['1.234,56', null], ['1,23.45', null], ['1.005', null], ['12 34', null], ['', null], ['abc', null], ['\u22123.00', -300]])('amount %s', (s, want) => { expect(parseBankAmount(s)).toBe(want) })
  it.each([['01/02/2026', 'MDY', '2026-01-02'], ['01/02/2026', 'DMY', '2026-02-01'], ['1/2/26', 'MDY', '2026-01-02'], ['2026-01-02', 'YMD', '2026-01-02'], ['20260102', 'YMD', '2026-01-02'], ['Jan 2, 2026', 'DMY', '2026-01-02'],
    ['02-Jan-26', 'MDY', '2026-01-02'], ['13/01/2026', 'MDY', null], ['02/30/2026', 'MDY', null], ['01/02/2026 10:15 AM', 'MDY', '2026-01-02']] as const)('date %s as %s', (s, f, want) => { expect(parseBankDate(s, f)).toBe(want) })
  it('keeps only the last four digits of long numbers', () => {
    expect(maskNumbers('XFER TO 000123456789 REF 1234-5678-9012-3456 ON 01-15-2026')).toBe('XFER TO x6789 REF x3456 ON 01-15-2026')
  })
  it('reads a check number out of text', () => { expect([checkNumberIn('CHECK #001043'), checkNumberIn('Check No. 1043'), checkNumberIn('CHECKCARD 0105')]).toEqual(['1043', '1043', null]) })
})

describe('CSV layouts', () => {
  it('title rows, signed amounts and a running balance that proves the signs', () => {
    const f = readCsvStatement('Operating Account x4321\nExported 02/01/2026\n\nDate,Description,Amount,Running Bal.\n01/02/2026,DEPOSIT,"1,000.00","1,500.00"\n01/05/2026,"SMITH, JOHN ""JS""",-200.00,"1,300.00"\n01/20/2026,CHECK 1043,-50.25,"1,249.75"\n')
    expect(f.questions).toEqual([])
    expect(f.errors).toEqual([])
    expect(pairs(f)).toEqual([['2026-01-02', 100000, 'DEPOSIT'], ['2026-01-05', -20000, 'SMITH, JOHN "JS"'], ['2026-01-20', -5025, 'CHECK 1043']])
    expect(f.lines[2].check_number).toBe('1043')
    expect([f.ending_balance_cents, f.ending_balance_date]).toEqual([124975, '2026-01-20'])
  })
  it('separate columns, withdrawals printed positive or negative, newest first', () => {
    for (const w of ['200.00', '-200.00', '(200.00)']) {
      const f = readCsvStatement(`Posted Date;Payee;Withdrawals;Deposits;Balance\n1/25/2026;Rent;;1000.00;1300.00\n1/5/2026;Roof;${w};;300.00\n1/2/2026;Open;;100.00;500.00`)
      expect(f.errors).toEqual([])
      expect(f.lines.map((l) => l.amount_cents)).toEqual([100000, -20000, 10000])
      expect([f.ending_balance_cents, f.ending_balance_date]).toEqual([130000, '2026-01-25'])
    }
  })
  it('unsigned amounts with a debit or credit word', () => {
    const f = readCsvStatement('Date,Transaction Type,Amount,Memo\n01/14/2026,Debit,20.00,Fee\n01/15/2026,Credit,30.00,Interest')
    expect([f.questions, f.lines.map((l) => l.amount_cents)]).toEqual([[], [-2000, 3000]])
  })
  it('a balance that shows the signs are the other way round', () => {
    const f = readCsvStatement('Date,Description,Amount,Balance\n01/14/2026,Fee,20.00,80.00\n01/15/2026,Interest,-30.00,110.00\n01/16/2026,Fee,10.00,100.00')
    expect([f.questions, f.lines.map((l) => l.amount_cents)]).toEqual([[], [-2000, 3000, -1000]])
  })
  it('asks when the file does not prove its layout, and stops asking once confirmed', () => {
    const none = readCsvStatement('"01/15/2026","-45.00","*","","MONTHLY FEE"\n"01/16/2026","100.00","*","","DEPOSIT"')
    expect(none.questions[0]).toMatch(/no column names/)
    expect(pairs(none)).toEqual([['2026-01-15', -4500, 'MONTHLY FEE'], ['2026-01-16', 10000, 'DEPOSIT']])
    const text = 'Date,Description,Amount\n01/02/2026,A,5.00\n03/04/2026,B,6.00'
    const q = readCsvStatement(text)
    expect(q.questions).toHaveLength(2) // day or month first, and which way positive goes
    expect(readCsvStatement(text, { mapping: { ...q.csv!.mapping, positive_is: 'out' } })).toMatchObject({ questions: [], lines: [{ amount_cents: -500 }, { amount_cents: -600 }] })
    expect(readCsvStatement(text, { saved: { signature: q.csv!.signature, mapping: q.csv!.mapping } }).questions).toEqual([])
    expect(readCsvStatement(text, { saved: { signature: 'other', mapping: q.csv!.mapping } }).questions).toHaveLength(2)
  })
  it('leaves out pending lines and totals, and says so; refuses a line it cannot read', () => {
    const f = readCsvStatement('Date,Description,Amount,Status\n01/14/2026,A,-1.00,Posted\n01/15/2026,B,2.00,Pending\n,Total,1.00,')
    expect(f.lines).toHaveLength(1)
    expect(f.skipped.map((s) => s.reason)).toEqual(['still pending at the bank', 'no date (a total or a note)'])
    expect(readCsvStatement('Date,Description,Amount\n01/14/2026,A,-1.00\n01/15/2026,B,2.0O').errors).toEqual(['Row 3: "2.0O" is not an amount.'])
    expect(readCsvStatement('Date,Description,Amount\n01/14/2026,"A,-1.00').errors[0]).toMatch(/quotation mark/)
    expect(readCsvStatement('hello\nworld').errors).toHaveLength(1)
  })
})

const ofx = (acct: string, trns: string, tail = '<LEDGERBAL><BALAMT>1249.75<DTASOF>20260131120000[-5:EST]</LEDGERBAL>') =>
  `OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>1<ACCTID>${acct}<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST>${trns}</BANKTRANLIST>${tail}</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`
describe('OFX and QFX', () => {
  const t = '<STMTTRN><TRNTYPE>CHECK<DTPOSTED>20260120120000<TRNAMT>-50.25<FITID>0001234567890001<CHECKNUM>1043<NAME>CHECK</STMTTRN>\n<STMTTRN>\n<TRNTYPE>CREDIT\n<DTPOSTED>20260131235959[-6:CST]\n<TRNAMT>1000.0000\n<FITID>A2\n<NAME>SMITH &amp; SONS\n<MEMO>RENT\n</STMTTRN>'
  it('reads SGML and XML alike', () => {
    for (const x of [t, t.replace(/<(TRNTYPE|DTPOSTED|TRNAMT|FITID|CHECKNUM|NAME|MEMO)>([^<\n]*)/g, '<$1>$2</$1>')]) {
      const f = readStatement(ofx('000987654321', x), { last4: '4321' })
      expect(f.errors).toEqual([])
      expect(pairs(f)).toEqual([['2026-01-20', -5025, 'CHECK'], ['2026-01-31', 100000, 'SMITH & SONS RENT']])
      expect([f.lines[0].check_number, f.ending_balance_cents, f.ending_balance_date]).toEqual(['1043', 124975, '2026-01-31'])
    }
  })
  it('refuses another account, a card and a foreign currency, without showing the full number', () => {
    expect(readOfxStatement(ofx('000987651111', t), '4321').errors).toEqual(['The file is for the account ending 1111, not 4321.'])
    expect(readOfxStatement('<OFX><CCSTMTRS></CCSTMTRS></OFX>', '4321').errors[0]).toMatch(/credit card/)
    expect(readOfxStatement(ofx('4321', t).replace('USD', 'CAD'), '4321').errors[0]).toMatch(/not US dollars/)
  })
  it('stores a hash of the bank id, never the id', async () => {
    const [l] = await hashRefs('acct', readOfxStatement(ofx('4321', t), '4321').lines)
    expect(l.bank_ref).toMatch(/^[0-9a-f]{32}$/)
  })
})

const ctx = { openingDate: '2025-12-31', frozenThrough: null, today: '2026-12-31' }
const L = (index: number, posted_date: string, amount_cents: number, description = 'FEE', bank_ref: string | null = null): StatementLine => ({ index, posted_date, amount_cents, description, check_number: null, bank_ref })
const E = (l: StatementLine, id = `e${l.index}`): ExistingLine => ({ id, posted_date: l.posted_date, amount_cents: l.amount_cents, description: l.description, check_number: l.check_number, bank_ref: l.bank_ref })

describe('never the same line twice', () => {
  it('an overlapping export adds only what is new, and identical lines are counted', () => {
    const jan = [L(0, '2026-01-05', -1500), L(1, '2026-01-20', -3000), L(2, '2026-01-20', -3000)]
    const second = [L(0, '2026-01-20', -3000), L(1, '2026-01-20', -3000), L(2, '2026-01-20', -3000), L(3, '2026-02-05', -1500)]
    const p = planImport(second, jan.map((l) => E(l)), ctx)
    expect(p.lines.map((l) => l.status)).toEqual(['already_imported', 'already_imported', 'new', 'new'])
    expect(planImport(jan, jan.map((l) => E(l)), ctx).to_import).toEqual([])
  })
  it('the same transaction dated or worded differently is a question, never a guess', () => {
    const p = planImport([L(0, '2026-01-04', -999, 'x'), L(1, '2026-01-06', -5000, 'ACH GREENLEAF LANDSCAPING'), L(2, '2026-01-09', -1, 'y')], [E(L(9, '2026-01-05', -5000, 'PENDING GREENLEAF'))], ctx)
    expect(p.lines[1]).toMatchObject({ status: 'possible_duplicate', like: { posted_date: '2026-01-05' } })
    expect([p.undecided, p.to_import.length]).toEqual([1, 2])
    const ex = [E(L(9, '2026-01-06', -5000, 'B'))]
    expect(planImport([L(0, '2026-01-06', -5000, 'A')], ex, { ...ctx, decisions: { 0: 'import' } }).to_import).toHaveLength(1)
    expect(planImport([L(0, '2026-01-06', -5000, 'A')], ex, { ...ctx, decisions: { 0: 'skip' } })).toMatchObject({ undecided: 0, to_import: [] })
  })
  it('bank ids: the same id is the same line even redated; a new id for an identical line is a question; so is an id repeated in one file', () => {
    const e = [E(L(0, '2026-01-05', -500, 'FEE', 'a'))]
    expect(planImport([L(0, '2026-01-07', -500, 'FEE 2', 'a')], e, ctx).lines[0].status).toBe('already_imported')
    expect(planImport([L(0, '2026-01-05', -500, 'FEE', 'b')], e, ctx).lines[0].status).toBe('possible_duplicate')
    expect(planImport([L(0, '2026-01-05', -500, 'FEE', 'a'), L(1, '2026-01-05', -500, 'FEE', 'b')], e, ctx).lines.map((l) => l.status)).toEqual(['already_imported', 'new'])
    expect(planImport([L(0, '2026-01-05', -500, 'FEE', 'a'), L(1, '2026-01-05', -500, 'FEE', 'a')], [], ctx).lines.map((l) => l.status)).toEqual(['new', 'possible_duplicate'])
  })
  it('keeps out lines before the start or in the future, and stops at a reconciled period', () => {
    const p = planImport([L(0, '2025-12-31', 1), L(1, '2027-01-01', 2), L(2, '2026-01-10', 3)], [], { ...ctx, frozenThrough: '2026-01-31' })
    expect(p.lines.map((l) => l.status)).toEqual(['before_start', 'future', 'reconciled'])
    expect(p.to_import).toEqual([])
    expect(p.errors[0]).toMatch(/Reopen that reconciliation/)
  })
  it('any sequence of overlapping exports ends with exactly the bank\'s own list', () => {
    const r = rng(21)
    for (let k = 0; k < 150; k++) {
      // Few amounts and texts, so identical lines are common. Dates two weeks apart keep the "nearby"
      // questions out; those are tested above.
      const truth = Array.from({ length: 25 }, () => ({ d: `2026-${String(1 + Math.floor(r() * 6)).padStart(2, '0')}-${r() < 0.5 ? '03' : '18'}`, c: -(1 + Math.floor(r() * 2)) * 1500, t: 'FEE' })).sort((a, b) => (a.d < b.d ? -1 : 1))
      const have: ExistingLine[] = []
      const covered = new Set<number>()
      for (let f = 0; f < 6; f++) {
        const [a, b] = [1 + Math.floor(r() * 6), 1 + Math.floor(r() * 6)].sort()
        for (let m = a; m <= b; m++) covered.add(m)
        const file = truth.filter((x) => Number(x.d.slice(5, 7)) >= a && Number(x.d.slice(5, 7)) <= b).map((x, i) => L(i, x.d, x.c, x.t))
        for (const l of planImport(file, have, ctx).to_import) have.push(E(l, `e${have.length}`))
      }
      const list = (rows: { d: string; c: number }[]) => rows.map((x) => `${x.d} ${x.c}`).sort()
      expect(list(have.map((h) => ({ d: h.posted_date, c: h.amount_cents })))).toEqual(list(truth.filter((x) => covered.has(Number(x.d.slice(5, 7))))))
    }
  })
})
