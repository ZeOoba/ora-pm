// Shown once per accrual company: which ledger account holds unpaid bills. Renders nothing when it is set.
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Select } from '../../components/form/inputs'
import { accountLabel } from './bill-helpers'
import { useAccounts, useCompanies, usePayableAccounts } from './use-ap-data'

export function PayableAccountSetup({ entityId }: { entityId: string }) {
  const qc = useQueryClient()
  const roles = usePayableAccounts()
  const companies = useCompanies()
  const accounts = useAccounts(entityId)
  const [picked, setPicked] = useState('')
  const save = useMutation({
    mutationFn: (accountId: string) => api.put(`/ap/payable-accounts/${entityId}`, { account_id: accountId }),
    onSuccess: () => { toast.success('Accounts payable account saved'); void qc.invalidateQueries({ queryKey: ['ap'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  const company = companies.data?.data.find((c) => c.id === entityId)
  if (!entityId || !roles.data || company?.accounting_basis !== 'accrual' || roles.data.data.some((r) => r.entity_id === entityId)) return null
  const options = (accounts.data?.data ?? []).filter((a) => a.is_active && a.account_type === 'liability')
  const value = picked || options.find((a) => a.qb_account_type === 'AP')?.id || ''
  return (
    <Card className="mb-4 space-y-3 p-4">
      <p className="text-sm text-foreground">Choose the accounts payable account for {company.name}. Approved bills are held there until they are paid.</p>
      <div className="flex flex-col gap-3 sm:flex-row">
        <Select aria-label="Accounts payable account" value={value} onChange={(e) => setPicked(e.target.value)}>
          <option value="">Select an account…</option>
          {options.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
        </Select>
        <Button className="shrink-0" disabled={!value || save.isPending} onClick={() => save.mutate(value)}>Save</Button>
      </div>
    </Card>
  )
}
