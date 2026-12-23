import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import type { Account, Company, Property, Vendor } from './bill-helpers'

export const useCompanies = () => useQuery({ queryKey: ['gl', 'entities'], queryFn: () => api.get<{ data: Company[] }>('/gl/entities') })
export const useVendors = () => useQuery({ queryKey: ['vendors', 'all'], queryFn: () => api.get<{ data: Vendor[] }>('/vendors') })
export const useAccounts = (entityId: string) => useQuery({ queryKey: ['gl', 'accounts', entityId], queryFn: () => api.get<{ data: Account[] }>(`/gl/entities/${entityId}/accounts`), enabled: !!entityId })
export const useProperties = () => useQuery({ queryKey: ['properties', 'all'], queryFn: () => api.listAll<Property>('/properties') })
export const usePayableAccounts = () => useQuery({ queryKey: ['ap', 'payable-accounts'], queryFn: () => api.get<{ data: { entity_id: string; account_id: string }[] }>('/ap/payable-accounts') })
