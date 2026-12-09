import { deflateSync } from 'node:zlib'
import { zipSync, strToU8 } from 'fflate'
import { Rng } from '../sandbox/rng.js'

// Fuzz corpus for the statement parser (ADR 0014, Phase 6). Everything here is GENERATED at test time from
// code and a seed: no binary fixture is committed, and nothing resembles a real statement (a hostile file
// carries the words "synthetic" or neutral filler, never a name, a number or a narration).

export interface FuzzCase { name: string; kind: 'pdf' | 'csv' | 'xlsx'; bytes: Buffer }

/** A small hand-built PDF: caller-supplied objects (object 1 is the catalog, 2 the page tree, 3 the page). */
export function buildPdf(objects: Record<number, string | Buffer>, o: { size?: number; badXref?: boolean; noTrailer?: boolean; root?: number } = {}): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')]
  const offsets: Record<number, number> = {}
  let pos = parts[0].length
  for (const [n, body] of Object.entries(objects)) {
    offsets[Number(n)] = pos
    const b = Buffer.concat([Buffer.from(`${n} 0 obj\n`, 'latin1'), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\nendobj\n', 'latin1')])
    parts.push(b); pos += b.length
  }
  const max = Math.max(...Object.keys(objects).map(Number))
  let xref = `xref\n0 ${max + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= max; i++) xref += offsets[i] === undefined ? '0000000000 65535 f \n' : `${String(o.badXref ? offsets[i] + 7 : offsets[i]).padStart(10, '0')} 00000 n \n`
  const tail = o.noTrailer ? '' : `${xref}trailer\n<< /Size ${o.size ?? max + 1} /Root ${o.root ?? 1} 0 R >>\nstartxref\n${o.badXref ? pos + 3 : pos}\n%%EOF\n`
  parts.push(Buffer.from(tail, 'latin1'))
  return Buffer.concat(parts)
}

const stream = (dict: string, data: Buffer | string) => {
  const d = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1')
  return Buffer.concat([Buffer.from(`<< ${dict} /Length ${d.length} >>\nstream\n`, 'latin1'), d, Buffer.from('\nendstream', 'latin1')])
}
const BASE = (extraCatalog = '', extraPage = '', content = 'BT /F1 12 Tf 72 720 Td (synthetic) Tj ET') => ({
  1: `<< /Type /Catalog /Pages 2 0 R ${extraCatalog} >>`,
  2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> ${extraPage} >>`,
  4: stream('', content),
  5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
})

/** The hostile PDFs. `valid` is a normal generated statement PDF (used for truncation and mutation). */
export function maliciousPdfs(valid: Buffer): FuzzCase[] {
  const c: FuzzCase[] = []
  const add = (name: string, bytes: Buffer) => c.push({ name, kind: 'pdf', bytes })

  add('javascript-open-action', buildPdf({ ...BASE('/OpenAction 6 0 R /AA << /O 6 0 R >>'), 6: '<< /S /JavaScript /JS (app.alert\\(1\\); this.exportDataObject\\({cName:"x",nLaunch:2}\\);) >>' }))
  add('javascript-annotation', buildPdf({ ...BASE('', '/Annots [6 0 R]'), 6: '<< /Type /Annot /Subtype /Widget /A << /S /JavaScript /JS (while\\(true\\){}) >> /Rect [0 0 10 10] >>' }))
  add('launch-action', buildPdf({ ...BASE('/OpenAction 6 0 R'), 6: '<< /S /Launch /F (cmd.exe) /Win << /F (cmd.exe) /P (/c calc) >> >>' }))
  add('embedded-file', buildPdf({ ...BASE('/Names << /EmbeddedFiles << /Names [(a.txt) 6 0 R] >> >>'), 6: '<< /Type /Filespec /F (a.txt) /EF << /F 7 0 R >> >>', 7: stream('/Type /EmbeddedFile', 'MZ synthetic payload') }))
  add('xfa-form', buildPdf({ ...BASE('/AcroForm 6 0 R'), 6: '<< /Fields [] /XFA [(template) 7 0 R] >>', 7: stream('', '<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><template/></xdp:xdp>') }))
  add('absurd-size-and-count', buildPdf(BASE(), { size: 2_147_483_647 }))
  add('page-count-claim', buildPdf({ ...BASE(), 2: '<< /Type /Pages /Kids [3 0 R] /Count 1000000 >>' }))
  add('many-objects', (() => {
    const objs: Record<number, string> = { ...BASE() } as unknown as Record<number, string>
    for (let i = 6; i < 30_000; i++) objs[i] = `<< /N ${i} >>`
    return buildPdf(objs)
  })())
  add('invalid-xref-offsets', buildPdf(BASE(), { badXref: true }))
  add('no-xref-no-trailer', buildPdf(BASE(), { noTrailer: true }))
  add('wrong-root', buildPdf(BASE(), { root: 99 }))
  add('page-tree-cycle', buildPdf({ ...BASE(), 2: '<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 2 >>' }))
  add('self-referencing-content', buildPdf({ ...BASE(), 4: '<< /Length 4 0 R >>\nstream\nxx\nendstream' }))
  add('deeply-nested-array', buildPdf({ ...BASE('/Deep 6 0 R'), 6: `${'['.repeat(60_000)}${']'.repeat(60_000)}` }))
  add('deeply-nested-dictionary', buildPdf({ ...BASE('/Deep 6 0 R'), 6: `${'<< /A '.repeat(20_000)}1${' >>'.repeat(20_000)}` }))
  add('deep-form-xobject-recursion', buildPdf({ ...BASE('', '/Resources << /XObject << /X 6 0 R >> >>', '/X Do'), 6: stream('/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /X 6 0 R >> >>', '/X Do') }))
  // Decompression bombs: a FlateDecode stream that inflates to 256 MiB of zeros (about 250 KiB on disk), as page content and as a fake image
  const bomb = deflateSync(Buffer.alloc(256 * 1024 * 1024), { level: 9 })
  add('flate-bomb-content-stream', buildPdf({ ...BASE(), 4: stream('/Filter /FlateDecode', bomb) }))
  add('flate-bomb-image', buildPdf({ ...BASE('', '/Resources << /XObject << /Im 6 0 R >> >>', '/Im Do'), 6: stream('/Type /XObject /Subtype /Image /Width 16000 /Height 16000 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode', bomb) }))
  add('huge-media-box', buildPdf({ ...BASE(), 3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 99999999 99999999] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>' }))
  add('truncated-in-stream', buildPdf(BASE()).subarray(0, 250))
  // Truncations of a real statement at several points
  for (const frac of [0.05, 0.3, 0.6, 0.95]) add(`truncated-valid-${Math.round(frac * 100)}pct`, valid.subarray(0, Math.floor(valid.length * frac)))
  add('header-only', Buffer.from('%PDF-1.7\n'))
  add('garbage-after-header', Buffer.concat([Buffer.from('%PDF-1.7\n'), new Rng('garbage').bytes(4096)]))
  add('large-random-body', Buffer.concat([Buffer.from('%PDF-1.7\n'), new Rng('large').bytes(8 * 1024 * 1024)]))
  return c
}

export function maliciousCsvs(): FuzzCase[] {
  const c: FuzzCase[] = []
  const add = (name: string, text: string | Buffer) => c.push({ name, kind: 'csv', bytes: Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8') })
  add('binary-garbage', new Rng('csv-bin').bytes(200_000))
  add('nul-bytes', 'Date,Narration,Debit,Credit,Balance\n\u0000\u0000,\u0000,1,2,3\n')
  add('unterminated-quote', 'Date,Narration,Debit,Credit,Balance\n01/04/2026,"never closed,10.00,,100.00\n02/04/2026,x,,5.00,105.00\n')
  add('single-giant-line', 'x'.repeat(8 * 1024 * 1024))
  add('hundred-thousand-columns', `${Array.from({ length: 100_000 }, (_, i) => `c${i}`).join(',')}\n${Array.from({ length: 100_000 }, () => '1').join(',')}\n`)
  add('too-many-rows', `Date,Narration,Debit,Credit,Balance\n${'01/04/2026,x,1.00,,10.00\n'.repeat(60_000)}`)
  add('invalid-utf8', Buffer.from([0xff, 0xfe, 0xfd, 0x2c, 0x80, 0x81, 0x0a, 0xc3, 0x28]))
  add('formula-injection', 'Date,Narration,Debit,Credit,Balance\n01/04/2026,"=HYPERLINK(""http://example.invalid"",""x"")",,10.00,10.00\n02/04/2026,"@SUM(1+1)*cmd|\' /C calc\'!A0",5.00,,5.00\n')
  add('empty', '')
  add('only-delimiters', ',,,,\n,,,,\n;;;;\n')
  add('mixed-delimiters-and-newlines', 'a,b;c\td|e\r\r\n\n,,\r\n"x""y",1\n')
  return c
}

const XLSX_PARTS = {
  ct: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
  wb: '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
  rels: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>',
}
const SHEET = (rows: string) => `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`
function xlsx(sheet: string | Uint8Array, shared?: string | Uint8Array): Buffer {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(XLSX_PARTS.ct), 'xl/workbook.xml': strToU8(XLSX_PARTS.wb), 'xl/_rels/workbook.xml.rels': strToU8(XLSX_PARTS.rels),
    'xl/worksheets/sheet1.xml': typeof sheet === 'string' ? strToU8(sheet) : sheet,
  }
  if (shared !== undefined) files['xl/sharedStrings.xml'] = typeof shared === 'string' ? strToU8(shared) : shared
  return Buffer.from(zipSync(files, { level: 9 }))
}

export function maliciousXlsx(): FuzzCase[] {
  const c: FuzzCase[] = []
  const add = (name: string, bytes: Buffer) => c.push({ name, kind: 'xlsx', bytes })
  add('not-a-zip', Buffer.concat([Buffer.from('PK\x03\x04'), new Rng('xlsx-junk').bytes(5000)]))
  add('zip-without-workbook', Buffer.from(zipSync({ 'hello.txt': strToU8('hi') })))
  // A sheet that inflates to 300 MiB (header says so: refused before inflating), and one inside the limit that still holds 70 MiB of rows
  add('zip-bomb-declared', xlsx(new Uint8Array(300 * 1024 * 1024)))
  add('zip-bomb-within-entry-limit', xlsx(Buffer.from(SHEET('<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>'.repeat(1_000_000)))))
  // 4 million shared strings (about 70 MiB inflated): many small objects, which the heap limit must stop
  add('huge-shared-strings', xlsx(SHEET('<row r="1"><c r="A1" t="s"><v>0</v></c></row>'), `<?xml version="1.0"?><sst>${'<si><t>x</t></si>'.repeat(4_000_000)}</sst>`))
  add('formula-cells', xlsx(SHEET('<row r="1"><c r="A1" t="str"><f>cmd|\' /C calc\'!A0</f><v>=1+1</v></c><c r="B1"><f>HYPERLINK("http://example.invalid","x")</f><v>1</v></c></row><row r="2"><c r="A2"><f>SUM(A1:A1048576)</f></c></row>')))
  add('absurd-cell-references', xlsx(SHEET('<row r="1"><c r="ZZZZZZZZZZ1"><v>1</v></c><c r="A0"><v>x</v></c><c r="@@"><v>2</v></c></row>')))
  add('absurd-date-serial', xlsx(SHEET('<row r="1"><c r="A1" s="0"><v>1e308</v></c><c r="B1"><v>NaN</v></c><c r="C1" t="s"><v>99999999999</v></c></row>')))
  add('entity-expansion-attempt', xlsx(SHEET('<row r="1"><c r="A1" t="inlineStr"><is><t>&#x10FFFF;&#xD800;&#0;&lt;&amp;lol;</t></is></c></row>')))
  add('row-count-over-limit', xlsx(SHEET(Array.from({ length: 30_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join(''))))
  return c
}

/** Seeded random damage to a valid file: bit flips, truncation, a deleted range, a duplicated range, injected garbage. */
export function mutate(valid: Buffer, seed: string, n: number): Buffer[] {
  const rng = new Rng(seed)
  const out: Buffer[] = []
  for (let i = 0; i < n; i++) {
    let b = Buffer.from(valid)
    const op = rng.int(0, 4)
    if (op === 0) for (let k = rng.int(1, 40); k > 0; k--) b[rng.int(0, b.length - 1)] ^= 1 << rng.int(0, 7)
    else if (op === 1) b = b.subarray(0, rng.int(1, b.length - 1))
    else if (op === 2) { const s = rng.int(0, b.length - 2); b = Buffer.concat([b.subarray(0, s), b.subarray(Math.min(b.length, s + rng.int(1, 400)))]) }
    else if (op === 3) { const s = rng.int(0, b.length - 2); const e = Math.min(b.length, s + rng.int(1, 600)); b = Buffer.concat([b.subarray(0, e), b.subarray(s, e), b.subarray(e)]) }
    else { const s = rng.int(0, b.length - 1); b = Buffer.concat([b.subarray(0, s), rng.bytes(rng.int(1, 200)), b.subarray(s)]) }
    out.push(b)
  }
  return out
}
