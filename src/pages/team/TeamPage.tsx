import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { PageHeader } from '../../components/PageHeader'
import { QueryState } from '../../components/QueryState'
import { SectionCard } from '../../components/EntityPage'
import { Badge } from '../../components/ui/Badge'
import { Select } from '../../components/form/inputs'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { ADMIN_ROLES, type AdminRole } from '../../../server/lib/admin-roles'

type Person = { email: string; role: AdminRole | null; can_sign_in: boolean }
type Team = { enforced: boolean; me: string; people: Person[] }
type Change = { email: string; role: AdminRole | '' }

const ROLE_LABEL: Record<AdminRole, string> = { owner: 'Owner', manager: 'Manager', bookkeeper: 'Bookkeeper', viewer: 'Viewer' }
const ROLE_TEXT: Record<AdminRole, string> = {
  owner: 'Everything, including the team, loading company data, deleting a building, setting up the books and signing a month.',
  manager: 'Buildings, tenants, leases, repairs and shared-cost recovery. Approves bills up to $5,000 that someone else entered, and voids charges. Cannot record payments or use the bank pages.',
  bookkeeper: 'Enters bills, records payments, and keeps the bank and the books. Cannot approve a bill, void a charge or change a lease.',
  viewer: 'Sees everything except this page. Changes nothing.',
}

const withArticle = (r: AdminRole) => (r === 'owner' ? 'an owner' : `a ${r}`)

const h = dataTableColumnHelper<Person>()

export function TeamPage() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['team'], queryFn: () => api.get<{ data: Team }>('/team').then((r) => r.data), staleTime: 0 })
  const [asking, setAsking] = useState<Change | null>(null)
  const save = useMutation<unknown, Error, Change>({
    mutationFn: ({ email, role }) => (role === '' ? api.del(`/team/${encodeURIComponent(email)}`) : api.put('/team', { email, role })),
    onSuccess: (_r, { email, role }) => {
      toast.success(role === '' ? `${email} has no role now` : `${email} is now ${withArticle(role)}`)
      setAsking(null)
      return qc.invalidateQueries({ queryKey: ['team'] })
    },
    onError: (e) => { setAsking(null); toast.error(e.message) },
  })
  const team = query.data
  const missing = team?.people.filter((p) => p.can_sign_in && !p.role).length ?? 0

  const columns = [
    h.accessor('email', { header: 'Person', enableSorting: true, cell: ({ row }) => <span className="font-medium">{row.original.email}{row.original.email === team?.me && <span className="text-muted-foreground"> (you)</span>}</span> }),
    h.accessor('role', { header: 'Role', cell: ({ row: { original: p } }) => (
      <Select aria-label={`Role of ${p.email}`} className="min-w-36 max-w-44 py-1" value={p.role ?? ''} disabled={save.isPending}
        onChange={(e) => setAsking({ email: p.email, role: e.target.value as Change['role'] })}>
        <option value="">No role</option>
        {ADMIN_ROLES.map((r) => <option key={r} value={r} disabled={!p.can_sign_in}>{ROLE_LABEL[r]}</option>)}
      </Select>
    ) }),
    h.accessor((p) => (p.can_sign_in ? 'Yes' : 'No'), { id: 'signin', header: 'Can sign in', cell: ({ row }) => <Badge tone={row.original.can_sign_in ? 'active' : 'neutral'}>{row.original.can_sign_in ? 'Yes' : 'No'}</Badge> }),
  ]

  return (
    <div>
      <PageHeader title="Team" subtitle="What each person may do." />
      <QueryState query={query}>
        {team && (
          <div className="flex flex-col gap-6">
            <p className="max-w-3xl text-sm">
              {team.enforced
                ? <><Badge tone="active">Roles are on</Badge> Each person can do only what their role allows. Someone with no role can do nothing.</>
                : <><Badge tone="warning">Roles are off</Badge> Everyone who can sign in can still do everything. {missing > 0
                  ? `Give everyone a role before turning roles on: ${missing} ${missing === 1 ? 'person has' : 'people have'} none.`
                  : 'Everyone has a role, so roles can be turned on: set ADMIN_ROLES_ENFORCED to true in the app’s hosting settings.'}</>}
            </p>
            <DataTable<Person> mode="client" columns={columns} queryKey={['team', 'people']} rows={team.people} getRowId={(p) => p.email} emptyTitle="Nobody yet" />
            <SectionCard title="What each role can do">
              <dl className="flex max-w-3xl flex-col gap-3 text-sm">
                {ADMIN_ROLES.map((r) => <div key={r}><dt className="font-semibold text-navy">{ROLE_LABEL[r]}</dt><dd>{ROLE_TEXT[r]}</dd></div>)}
              </dl>
            </SectionCard>
          </div>
        )}
      </QueryState>
      <ConfirmDialog open={asking !== null} onOpenChange={(o) => { if (!o) setAsking(null) }} pending={save.isPending}
        title={asking?.role ? `Make ${asking.email} ${withArticle(asking.role)}?` : `Remove the role of ${asking?.email ?? ''}?`}
        description={asking?.role ? ROLE_TEXT[asking.role] : 'They will not be able to do anything while roles are on.'}
        confirmLabel={asking?.role ? 'Save role' : 'Remove role'} destructive={asking?.role === ''} onConfirm={() => { if (asking) save.mutate(asking) }} />
    </div>
  )
}
