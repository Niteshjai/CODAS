// Logos of Indian banks and the other institutions shown on asset cards, served from
// public/logos/<id>.png. Each file is the institution's own site icon (or Google's cached copy of
// it), downloaded once and resized to a square PNG: 128 px, or 2x the source when the institution
// only publishes a small favicon. They load from our own origin, so the browser never tells a third
// party which institutions a user holds accounts with.
//
// Matching uses whole words in a fixed order: more specific names come first ("South Indian Bank"
// before "Indian Bank", "City Union Bank" before "Union Bank"), and "Bank of India" excludes the
// banks whose names end with it. Institutions without a usable logo (Indian Bank, Paytm Payments
// Bank) are left out, so callers show their monogram.

const LOGOS: [id: string, pattern: RegExp][] = [
  // Names that contain another bank's name come before it
  ['sib', /\bsouth indian bank\b/i],
  ['iob', /\bindian overseas bank\b|\biob\b/i],
  ['cub', /\bcity union bank\b/i],
  ['union', /(?<!city )\bunion bank\b/i],
  ['cbi', /\bcentral bank of india\b/i],
  ['sbi', /\bstate bank of india\b|\bsbi\b/i],
  ['boi', /(?<!(?:state|central|union|reserve) )\bbank of india\b|\bboi\b/i],
  ['ippb', /\bindia post payments bank\b|\bippb\b/i],
  ['airtelbank', /\bairtel payments\b/i],
  // Public sector banks
  ['bob', /\bbank of baroda\b/i],
  ['mahabank', /\bbank of maharashtra\b/i],
  ['canara', /\bcanara\b/i],
  ['psb', /\bpunjab\s*(?:and|&)\s*sind\b/i],
  ['pnb', /\bpunjab national bank\b|\bpnb\b/i],
  ['uco', /\buco\b/i],
  // Private sector banks
  ['hdfc', /\bhdfc\b/i],
  ['icici', /\bicici\b/i],
  ['axis', /\baxis\b/i],
  ['kotak', /\bkotak\b/i],
  ['indusind', /\bindusind\b/i],
  ['yes', /\byes bank\b/i],
  ['idbi', /\bidbi\b/i],
  ['idfcfirst', /\bidfc\b/i],
  ['federal', /\bfederal bank\b/i],
  ['rbl', /\brbl\b|\bratnakar bank\b/i],
  ['bandhan', /\bbandhan\b/i],
  ['csb', /\bcsb bank\b|\bcatholic syrian bank\b/i],
  ['dcb', /\bdcb\b|\bdevelopment credit bank\b/i],
  ['dhanlaxmi', /\bdhanla(?:x|ksh)mi\b/i],
  ['jkbank', /\bjammu\s*(?:and|&)\s*kashmir bank\b|\bj\s*&\s*k bank\b/i],
  ['karnataka', /\bkarnataka bank\b/i],
  ['kvb', /\bkarur vysya\b|\bkvb\b/i],
  ['nainital', /\bnainital bank\b/i],
  ['tmb', /\btamilnad mercantile\b|\btmb\b/i],
  // Small finance and payments banks
  ['au', /\bau small finance\b|\bau bank\b/i],
  ['equitas', /\bequitas\b/i],
  ['ujjivan', /\bujjivan\b/i],
  ['jana', /\bjana small finance\b|\bjana bank\b/i],
  ['esaf', /\besaf\b/i],
  ['suryoday', /\bsuryoday\b/i],
  ['utkarsh', /\butkarsh\b/i],
  ['fino', /\bfino payments\b|\bfino bank\b/i],
  // Foreign banks with retail customers in India
  ['sc', /\bstandard chartered\b/i],
  ['hsbc', /\bhsbc\b/i],
  ['dbs', /\bdbs\b/i],
  ['citi', /\bciti(?:bank)?\b/i],
  // Insurers, brokers, fund houses and government schemes
  ['lic', /\blic\b|\blife insurance corporation\b/i],
  ['zerodha', /\bzerodha\b/i],
  ['groww', /\bgroww\b/i],
  ['ppfas', /\bparag parikh\b|\bppfas\b/i],
  ['epfo', /\bepfo?\b|\bemployees'? provident fund\b/i],
  ['nps', /\bnps\b|\bpfrda\b|\bnational pension\b|\bnsdl cra\b/i],
];

/** Every logo id; public/logos/<id>.png exists for each (checked by e2e/institutionLogos.spec.ts). */
export const LOGO_IDS = LOGOS.map(([id]) => id);

/** The logo id for an institution name, or null when we have no logo for it. */
export function institutionLogoId(name: string | null | undefined): string | null {
  if (!name) return null;
  return LOGOS.find(([, re]) => re.test(name))?.[0] ?? null;
}

/** Path of the institution's logo under the site root, or null when we have none. */
export function institutionLogo(name: string | null | undefined): string | null {
  const id = institutionLogoId(name);
  return id ? `/logos/${id}.png` : null;
}
