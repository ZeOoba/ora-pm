export const ROLE_LABELS: { role: 'due_from_affiliates' | 'due_to_affiliates' | 'member_contributions' | 'member_distributions'; label: string; type: string }[] = [
  { role: 'due_from_affiliates', label: 'Due from affiliates (other companies owe this one)', type: 'asset' },
  { role: 'due_to_affiliates', label: 'Due to affiliates (this company owes others)', type: 'liability' },
  { role: 'member_contributions', label: 'Member contributions', type: 'equity' },
  { role: 'member_distributions', label: 'Member distributions', type: 'equity' },
]

export type Choice = 'loan' | 'repayment' | 'equity' | 'distribution' | 'contribution'
export const CHOICES: { value: Choice; label: string; effect: string }[] = [
  { value: 'distribution', label: 'Distribution to the owners', effect: 'Lowers cash and records each member\'s share as a distribution. It is not an expense.' },
  { value: 'contribution', label: 'Contribution from the owners', effect: 'Raises cash and records each member\'s share as a contribution. It is not income.' },
  { value: 'loan', label: 'Between companies: to be paid back', effect: 'The sender shows the money as due from the other company, and the receiver shows the same amount as due to it.' },
  { value: 'repayment', label: 'Between companies: paying back', effect: 'Lowers what the sender owes the receiver, in both companies.' },
  { value: 'equity', label: 'Between companies: not to be paid back', effect: 'A distribution by the sender and a contribution to the receiver, with the same member shares in both.' },
]
export const usesSplit = (c: Choice) => c === 'distribution' || c === 'contribution' || c === 'equity'
export const hasFrom = (c: Choice) => c !== 'contribution'
export const hasTo = (c: Choice) => c !== 'distribution'

export type TransferRow = {
  id: string; kind: 'intercompany' | 'distribution' | 'contribution'; treatment: 'loan' | 'repayment' | 'equity' | null
  from_entity_id: string | null; to_entity_id: string | null; transfer_date: string; cents: number; reference: string | null; memo: string | null
  split_reason: string | null; voided_on: string | null; void_reason: string | null
  owner_transfer_splits: { member_id: string; cents: number; owner_members: { name: string } | null }[]
}
export function transferLabel(t: Pick<TransferRow, 'kind' | 'treatment'>): string {
  if (t.kind === 'distribution') return 'Distribution'
  if (t.kind === 'contribution') return 'Contribution'
  return t.treatment === 'loan' ? 'Loan between companies' : t.treatment === 'repayment' ? 'Repayment between companies' : 'Transfer as equity'
}

/** What a pair's balance means in words, from A's books: "B owes A" / "A owes B". */
export function whoOwes(aSays: number, a: string, b: string): string {
  return aSays === 0 ? 'Nothing owed' : aSays > 0 ? `${b} owes ${a}` : `${a} owes ${b}`
}

/** Sum of percentage texts in units of 0.000001%, or null when one is not a valid percentage. */
export function percentTotal(values: string[]): number | null {
  let total = 0
  for (const v of values) {
    const m = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(v.trim())
    if (!m) return null
    total += Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'))
  }
  return total
}
export const percentText = (units: number) => `${Math.floor(units / 1_000_000)}.${String(units % 1_000_000).padStart(6, '0')}`.replace(/\.?0+$/, '')
