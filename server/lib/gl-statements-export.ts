// CSV and Excel files of a financial statement. Amounts are written from integer cents, never
// through floating point. The .xlsx is built here with no dependency: an uncompressed ZIP of the few
// XML parts Excel needs, which runs in a Pages Function.
import { rangeLabel, type AccountLedger, type Statement } from './gl-statements'

export interface SheetRow { cells: (string | number | null)[]; depth?: number; bold?: boolean; rule?: boolean }
export interface Sheet { name: string; widths: number[]; kinds: ('text' | 'money' | 'percent')[]; rows: SheetRow[]; headerRows: number }

const cents = (n: number) => `${n < 0 ? '-' : ''}${Math.floor(Math.abs(n) / 100)}.${String(Math.abs(n) % 100).padStart(2, '0')}`
const SOURCE: Record<string, string> = { manual: 'Journal entry', reversal: 'Reversal', opening_balance: 'Opening balance', ar_posting: 'Tenant charge or payment', document: 'Document' }
export const sourceLabel = (s: string | null) => (s === null ? 'Year end' : SOURCE[s] ?? s)

export function statementSheets(s: Statement): Sheet[] {
  const n = s.columns.length
  const pad = (label: string): SheetRow => ({ cells: [label] })
  const main: Sheet = {
    name: s.title.slice(0, 31), widths: [46, ...s.columns.map(() => 17)], kinds: ['text', ...s.columns.map((c) => c.kind)], headerRows: 7,
    rows: [
      { cells: [s.title], bold: true }, pad(s.companies.map((c) => c.name).join(', ')), pad(s.period), pad(s.basis_label), pad(''),
      { cells: ['Account', ...s.columns.map((c) => c.label)], bold: true },
      { cells: ['', ...s.columns.map((c) => [c.sub, c.status === 'unavailable' ? 'not available' : null].filter(Boolean).join('; '))] },
      ...s.rows.map((r): SheetRow => ({ cells: [r.label, ...r.values], depth: r.depth, bold: r.kind !== 'account', rule: r.kind === 'total' || r.kind === 'grand' || r.kind === 'subtotal' })),
    ],
  }
  const notes: Sheet = {
    name: 'Checks and notes', widths: [60, 24, 24, 24, 40], kinds: Array.from({ length: 5 }, () => 'text' as const), headerRows: 0,
    rows: [
      { cells: ['Checks'], bold: true },
      ...s.checks.flatMap((c) => c.items.map((i): SheetRow => ({ cells: [`${c.label}: ${i.column}`, cents(i.left_cents), cents(i.right_cents), i.left_cents === i.right_cents ? 'agrees' : 'DOES NOT AGREE'] }))),
      ...(s.warnings.length ? [pad(''), { cells: ['Notes'], bold: true }, ...s.warnings.map(pad)] : []),
      ...(s.treatments.length ? [pad(''), { cells: ['How accounts were treated', 'Shown as', 'Why', 'Review?', 'Companies'], bold: true },
        ...s.treatments.map((t): SheetRow => ({ cells: [t.account, t.shown_as, t.reason, t.review ? 'please check' : '', t.companies.join(', ')] }))] : []),
    ],
  }
  return n ? [main, notes] : [notes]
}

export function ledgerSheets(l: AccountLedger): Sheet[] {
  return [{
    name: 'Account detail', widths: [12, 24, 50, 16, 16, 18], kinds: ['text', 'text', 'text', 'money', 'money', 'money'], headerRows: 5,
    rows: [
      { cells: [`Account detail: ${[l.account.number, l.account.name].filter(Boolean).join(' ')}`], bold: true },
      { cells: [`${l.company.name}, ${l.company.basis} basis`] }, { cells: [rangeLabel(l.from, l.to)] }, { cells: [''] },
      { cells: ['Date', 'Type', 'Memo', 'Debit', 'Credit', 'Balance'], bold: true },
      { cells: [l.from, '', 'Opening balance', null, null, l.opening_cents] },
      ...l.rows.map((r): SheetRow => ({ cells: [r.date, sourceLabel(r.source), r.memo, r.debit_cents || null, r.credit_cents || null, r.balance_cents] })),
      { cells: [l.to, '', 'Ending balance', l.debit_cents, l.credit_cents, l.ending_cents], bold: true, rule: true },
      ...l.warnings.map((w): SheetRow => ({ cells: ['', '', w] })),
    ],
  }]
}

// ── CSV ──────────────────────────────────────────────────────────────────────────────────────────
// Text that a spreadsheet would run as a formula gets a leading apostrophe, also when
// spaces (an indented account name) come first; amounts are written by us.
const csvText = (v: string) => {
  const s = /^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/.test(v) ? `'${v}` : v
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
const AMOUNT = /^-?\d+\.\d\d$/
export function toCsvFile(sheets: Sheet[]): string {
  const one = (sh: Sheet) => sh.rows.map((r) => r.cells.map((c, i) => {
    if (c === null) return ''
    if (typeof c === 'number') return cents(c)
    return AMOUNT.test(c) ? c : csvText(i === 0 && r.depth ? `${'  '.repeat(r.depth)}${c}` : c)
  }).join(',')).join('\r\n')
  return `\uFEFF${sheets.map(one).join('\r\n\r\n')}\r\n`
}

// ── XLSX ─────────────────────────────────────────────────────────────────────────────────────────
const xml = (s: string) => s
  // Characters XML 1.0 forbids would make Excel refuse the whole file.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const column = (i: number): string => (i < 26 ? '' : column(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26))
const MAX_DEPTH = 8
// Style index = kind (text 0, money 1, percent 2) and emphasis (plain 0, bold 1, bold with a rule 2), then text indents.
const styleOf = (kind: number, emphasis: number, depth: number) => (kind === 0 ? 9 + emphasis * (MAX_DEPTH + 1) + Math.min(depth, MAX_DEPTH) : kind * 3 + emphasis)

function stylesXml(): string {
  const xf = (num: number, e: number, indent: number) =>
    `<xf numFmtId="${num}" fontId="${e ? 1 : 0}" fillId="0" borderId="${e === 2 ? 1 : 0}" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"${indent ? ` applyAlignment="1"><alignment indent="${indent}"/></xf>` : '/>'}`
  const xfs = [0, 164, 10].flatMap((num) => [0, 1, 2].map((e) => xf(num, e, 0)))
  for (const e of [0, 1, 2]) for (let d = 0; d <= MAX_DEPTH; d++) xfs.push(xf(0, e, d))
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00;(#,##0.00);0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top style="thin"/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs></styleSheet>`
}
function sheetXml(sh: Sheet): string {
  const rows = sh.rows.map((r, y) => {
    const e = r.rule ? 2 : r.bold ? 1 : 0
    const cells = r.cells.map((c, x) => {
      if (c === null || c === '') return ''
      const ref = `${column(x)}${y + 1}`
      if (typeof c === 'number') {
        const pct = sh.kinds[x] === 'percent'
        // Percent cells hold basis points; Excel's percent format wants the fraction.
        return `<c r="${ref}" s="${styleOf(pct ? 2 : 1, e, 0)}"><v>${pct ? String(c / 10_000) : cents(c)}</v></c>`
      }
      return `<c r="${ref}" s="${styleOf(0, e, x === 0 ? r.depth ?? 0 : 0)}" t="inlineStr"><is><t xml:space="preserve">${xml(c)}</t></is></c>`
    }).join('')
    return `<row r="${y + 1}">${cells}</row>`
  }).join('')
  const pane = sh.headerRows ? `<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="${sh.headerRows}" topLeftCell="B${sh.headerRows + 1}" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>` : ''
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${pane}<cols>${sh.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${rows}</sheetData></worksheet>`
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(b: Uint8Array): number {
  let c = 0xffffffff
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
/** A ZIP archive with stored (uncompressed) entries. */
function zip(files: [string, string][]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder()
  const local: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  const header = (sig: number, fields: [number, 2 | 4][]) => {
    const v = new DataView(new ArrayBuffer(4 + fields.reduce((s, f) => s + f[1], 0)))
    v.setUint32(0, sig, true)
    let at = 4
    for (const [n, size] of fields) { if (size === 2) v.setUint16(at, n, true); else v.setUint32(at, n, true); at += size }
    return new Uint8Array(v.buffer)
  }
  for (const [name, text] of files) {
    const [nm, data] = [enc.encode(name), enc.encode(text)]
    // version 2.0, UTF-8 names, stored, a fixed 1980-01-01 timestamp
    const common: [number, 2 | 4][] = [[20, 2], [0x0800, 2], [0, 2], [0, 2], [0x21, 2], [crc32(data), 4], [data.length, 4], [data.length, 4], [nm.length, 2], [0, 2]]
    const lh = header(0x04034b50, common)
    local.push(lh, nm, data)
    central.push(header(0x02014b50, [[20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]]), nm)
    offset += lh.length + nm.length + data.length
  }
  const size = central.reduce((s, p) => s + p.length, 0)
  const parts = [...local, ...central, header(0x06054b50, [[0, 2], [0, 2], [files.length, 2], [files.length, 2], [size, 4], [offset, 4], [0, 2]])]
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}
export function toXlsxFile(sheets: Sheet[]): Uint8Array<ArrayBuffer> {
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const ct = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  return zip([
    ['[Content_Types].xml', `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${ct}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${ct}.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${ct}.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${head}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>${sheets.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', stylesXml()],
    ...sheets.map((s, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)]),
  ])
}
