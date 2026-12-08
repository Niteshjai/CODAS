// The statement classifier's category taxonomy, mirrored from the backend (assetmap/backend/src/classifier/categoryConfig.ts)
// so the console can offer it for a reviewer's reclassification. The backend stays the authority: org merchant
// memory only accepts ids it knows. Regenerate when the backend list changes.
export interface TaxonomyCategory { id: string; label: string; group: 'expense' | 'revenue' | 'transfer' | 'ignore'; subcategories: string[] }
export const CATEGORY_TAXONOMY: TaxonomyCategory[] = [
  { id: 'SUBSCRIPTIONS', label: "Subscriptions", group: 'expense', subcategories: ["OTT","Music","Software","Cloud","News"] },
  { id: 'FOOD', label: "Food & Dining", group: 'expense', subcategories: ["Groceries","Delivery","Restaurant","Cafe"] },
  { id: 'RENT', label: "Rent & Housing", group: 'expense', subcategories: ["Rent","Society","Electricity","Gas","Water"] },
  { id: 'RECHARGE', label: "Recharge & Telecom", group: 'expense', subcategories: ["Mobile","DTH","Broadband"] },
  { id: 'EMI', label: "EMIs & Loans", group: 'expense', subcategories: ["Home loan","Car loan","Personal loan","Education loan"] },
  { id: 'INSURANCE', label: "Insurance", group: 'expense', subcategories: ["Life","Health","Vehicle","Term"] },
  { id: 'BILLS', label: "Bills & Utilities", group: 'expense', subcategories: ["Electricity","Water","Gas","Property tax"] },
  { id: 'INVESTMENTS', label: "Investments", group: 'expense', subcategories: ["Mutual funds","Stocks","FD","NPS","PPF"] },
  { id: 'SHOPPING', label: "Shopping", group: 'expense', subcategories: ["Online","Clothing","Electronics","Beauty"] },
  { id: 'TRAVEL', label: "Travel & Transport", group: 'expense', subcategories: ["Flight","Train","Hotel","Cab","Fuel","Metro"] },
  { id: 'HEALTH', label: "Health & Medical", group: 'expense', subcategories: ["Pharmacy","Hospital","Doctor","Diagnostic"] },
  { id: 'EDUCATION', label: "Education", group: 'expense', subcategories: ["School","College","Online courses","Coaching"] },
  { id: 'PARTY', label: "Party & Entertainment", group: 'expense', subcategories: ["Events","Gifts","Nightlife","Recreation"] },
  { id: 'TRANSFERS', label: "Transfers", group: 'transfer', subcategories: ["UPI","NEFT","IMPS","RTGS","Wallet","Other"] },
  { id: 'ATM', label: "Cash Withdrawal", group: 'expense', subcategories: ["ATM"] },
  { id: 'CHARITY', label: "Charity & Donations", group: 'expense', subcategories: ["Religious","NGO","Government"] },
  { id: 'BANK_CHARGES', label: "Bank Charges & Fees", group: 'expense', subcategories: ["Charges","GST","Penalty","Card fee"] },
  { id: 'OTHER_EXPENSE', label: "Other Spending", group: 'expense', subcategories: ["Other"] },
  { id: 'SALARY', label: "Salary", group: 'revenue', subcategories: ["Primary","Freelance","Bonus","Arrears"] },
  { id: 'INVESTMENT_RETURN', label: "Investment Returns", group: 'revenue', subcategories: ["Dividend","Interest","Capital gains","Rent received"] },
  { id: 'REFUNDS', label: "Refunds", group: 'revenue', subcategories: ["E-commerce","Insurance","Tax","Reimbursement"] },
  { id: 'BUSINESS_INCOME', label: "Business Income", group: 'revenue', subcategories: ["Client","Invoice","GST refund"] },
  { id: 'OTHER_INCOME', label: "Other Income", group: 'revenue', subcategories: ["Cashback","Incentive","Gift received"] },
]
export const INCOME_CATEGORIES = CATEGORY_TAXONOMY.filter(c => c.group === 'revenue').map(c => c.id)
export const taxonomyById = (id: string) => CATEGORY_TAXONOMY.find(c => c.id === id)
