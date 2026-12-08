// Expectations about documents: the heuristic lists the detectors compare a statement against.
//
// TODO(verify with real sample): EVERY entry in this file is a heuristic. Bank-specific expectations
// exist ONLY for the five fictional sandbox banks (src/sandbox/bankStyles.ts, the templates in
// parsing/templates.ts). No real bank's producer string, font, narration or layout is described here
// and none may be added without real sample statements and a test from each (ADR 0014).

/**
 * PDF producer / creator strings of consumer editors and online editing tools. A statement a bank
 * generated is not normally saved by one of these. Heuristic and incomplete: a product missing here
 * simply is not flagged, and some of these are also used legitimately (a statement printed to PDF
 * from a word processor by the customer, a scan tool). TODO(verify with real sample)
 */
export const CONSUMER_EDITORS: { id: string; re: RegExp }[] = [
  { id: 'word_processor', re: /\b(microsoft(?:\(r\))? word|libreoffice writer|openoffice|wps (writer|office)|google docs|pages)\b/i },
  { id: 'spreadsheet', re: /\b(microsoft(?:\(r\))? excel|libreoffice calc|google sheets|numbers)\b/i },
  { id: 'online_pdf_tool', re: /\b(ilovepdf|smallpdf|sejda|pdfescape|pdf24|dochub|pdfcandy|soda ?pdf|pdf ?editor online|online2pdf|pdffiller)\b/i },
  { id: 'desktop_pdf_editor', re: /\b(acrobat (pro|dc|distiller)|foxit (phantom|reader|editor)|nitro|pdf-?xchange|master pdf|pdfelement|wondershare|pdfsam)\b/i },
  { id: 'image_or_design_tool', re: /\b(photoshop|illustrator|gimp|canva|inkscape|paint|affinity|figma|coreldraw|indesign)\b/i },
  { id: 'os_print_or_preview', re: /\b(quartz pdfcontext|microsoft: print to pdf|preview)\b/i },
]

/**
 * What the fictional sandbox banks' statement engines write into the PDF Producer field (the
 * synthetic generator writes exactly these). A real bank has no entry: a statement of an unknown
 * bank is never flagged for a producer mismatch. TODO(verify with real sample)
 */
export const FICTIONAL_BANK_PRODUCERS: Record<string, string[]> = {
  saffron: ['Saffron Statement Engine 1.0'],
  deccan: ['Deccan Statement Engine 1.0'],
  konkan: ['Konkan Statement Engine 1.0'],
  indus_coop: ['Indus Valley Statement Engine 1.0'],
  zenith: ['Zenith Statement Engine 1.0'],
}

/**
 * Expected narration shape per transaction mode for the fictional banks: the synthetic generator
 * writes UPI / NEFT / IMPS / RTGS as MODE-PARTY-... and the others as space-separated words.
 * 'prefixed' means the narration starts with the mode word and the delimiter. TODO(verify with real sample)
 */
export const FICTIONAL_NARRATION_EXPECTATION: Record<string, { delimiter: string; prefixed: boolean }> = {
  UPI: { delimiter: '-', prefixed: true },
  NEFT: { delimiter: '-', prefixed: true },
  IMPS: { delimiter: '-', prefixed: true },
  RTGS: { delimiter: '-', prefixed: true },
}
export const FICTIONAL_BANK_IDS = Object.keys(FICTIONAL_BANK_PRODUCERS)
