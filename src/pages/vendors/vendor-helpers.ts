import type { Vendor } from '../bills/bill-helpers'

export const TAX_CLASS_LABELS: [string, string][] = [
  ['individual', 'Individual or sole proprietor'], ['partnership', 'Partnership'], ['c_corp', 'C corporation'], ['s_corp', 'S corporation'], ['llc_disregarded', 'LLC, one owner'],
  ['llc_partnership', 'LLC taxed as a partnership'], ['llc_corp', 'LLC taxed as a corporation'], ['exempt', 'Tax-exempt or government'], ['other', 'Other'],
]
/** What is still missing from the W-9 for 1099 season. */
export const w9Missing = (v: Pick<Vendor, 'w9_received_on' | 'tin_last4' | 'tax_classification'>): string[] =>
  [v.w9_received_on ? '' : 'W-9', v.tin_last4 ? '' : 'id digits', v.tax_classification ? '' : 'classification'].filter(Boolean)
