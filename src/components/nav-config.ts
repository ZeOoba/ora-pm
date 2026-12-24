import {
  ArrowLeftRight,
  ArrowRightLeft,
  Banknote,
  BookOpen,
  Building2,
  CalendarClock,
  CalendarSync,
  Download,
  FileSpreadsheet,
  FileText,
  Grid2x2,
  HandCoins,
  ListTree,
  Scale,
  BookCheck,
  Home,
  LayoutList,
  Landmark,
  Receipt,
  ReceiptText,
  ScrollText,
  ShieldCheck,
  UserCog,
  Users,
  Wallet,
  CalendarCheck2,
  ChartNoAxesColumn,
  Contact,
  FileCheck2,
  FolderInput,
  GitCompare,
  History,
  ListChecks,
  Vault,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

export type NavItem = { to: string; label: string; icon: LucideIcon }
export type NavGroup = { heading?: string; items: NavItem[] }
export type Crumb = { label: string; to?: string }

/**
 * Information architecture from the Claude Design "ORA PM" prototype: Today, then Portfolio ·
 * Leasing · Maintenance · Money · Books. Pages the prototype doesn't name are nested under the closest group so
 * every route stays one click away. Only routes that exist in src/router.tsx (enforced by
 * tests/components/nav-config.test.ts).
 */
export const NAV_GROUPS: NavGroup[] = [
  { items: [{ to: '/', label: 'Today', icon: Home }] },
  {
    heading: 'Portfolio',
    items: [
      { to: '/portfolio', label: 'Overview', icon: LayoutList },
      { to: '/properties', label: 'Properties', icon: Building2 },
      { to: '/units', label: 'Units', icon: Grid2x2 },
      { to: '/tenants', label: 'Tenants', icon: Users },
      { to: '/leases', label: 'Leases', icon: FileText },
      { to: '/rent-roll', label: 'Rent roll', icon: ScrollText },
      { to: '/insurance', label: 'Insurance', icon: ShieldCheck },
      { to: '/company-data', label: 'Load company data', icon: FolderInput },
      { to: '/data-health', label: 'Data health', icon: ListChecks },
    ],
  },
  {
    heading: 'Leasing',
    items: [
      { to: '/renewals', label: 'Renewals', icon: CalendarSync },
      { to: '/critical-dates', label: 'Critical dates', icon: CalendarClock },
    ],
  },
  {
    heading: 'Maintenance',
    items: [
      { to: '/work-orders', label: 'Work orders', icon: Wrench },
      { to: '/vendors', label: 'Vendors', icon: Contact },
    ],
  },
  {
    heading: 'Money',
    items: [
      { to: '/ar', label: 'Collections', icon: HandCoins },
      { to: '/billing', label: 'Billing', icon: Receipt },
      { to: '/payments', label: 'Payments', icon: Banknote },
      { to: '/statements', label: 'Statements', icon: FileSpreadsheet },
      { to: '/cam', label: 'CAM', icon: Landmark },
    ],
  },
  {
    heading: 'Books',
    items: [
      { to: '/transactions', label: 'Transactions', icon: ArrowLeftRight },
      { to: '/expenses', label: 'Expenses', icon: ReceiptText },
      { to: '/budgets', label: 'Budgets', icon: Wallet },
      { to: '/reports', label: 'Reports', icon: BookOpen },
      { to: '/books/bills', label: 'Bills', icon: ReceiptText },
      { to: '/books/banking', label: 'Bank matching', icon: Landmark },
      { to: '/books/financials', label: 'Financials', icon: ChartNoAxesColumn },
      { to: '/books/deposits', label: 'Security deposits', icon: Vault },
      { to: '/books/owner-funds', label: 'Owner funds', icon: ArrowRightLeft },
      { to: '/books/tax-forms', label: '1099 data', icon: FileCheck2 },
      { to: '/books/compare', label: 'QuickBooks compare', icon: GitCompare },
      { to: '/books/close', label: 'Month-end close', icon: CalendarCheck2 },
      { to: '/books/chart-of-accounts', label: 'Chart of accounts', icon: ListTree },
      { to: '/books/opening-balances', label: 'Opening balances', icon: Scale },
      { to: '/books/ar-posting', label: 'AR posting', icon: BookCheck },
      { to: '/books/balance-forward', label: 'Balance forward', icon: ArrowRightLeft },
      { to: '/exports', label: 'QB export', icon: Download },
    ],
  },
  {
    heading: 'Control',
    items: [
      { to: '/history', label: 'Change history', icon: History },
      { to: '/team', label: 'Team', icon: UserCog },
    ],
  },
]

export function flatNavItems(): NavItem[] {
  return NAV_GROUPS.flatMap((g) => g.items)
}

const SEGMENT_LABELS: Record<string, string> = { new: 'New', edit: 'Edit', intake: 'Intake' }

/** Whether `pathname` is the nav item's page or beneath it (e.g. /leases/123 under /leases). */
export function isNavActive(pathname: string, to: string): boolean {
  return to === '/' ? pathname === '/' : pathname === to || pathname.startsWith(`${to}/`)
}

/** Breadcrumb trail derived from nav-config + pathname; [] for paths outside the nav. */
export function breadcrumbFor(pathname: string): Crumb[] {
  if (pathname === '/') return [{ label: 'Today', to: '/' }]
  const parts = pathname.split('/').filter(Boolean)
  for (const group of NAV_GROUPS) {
    // A page is one segment (/leases) or two (/books/bills); anything after it is a record.
    const item = group.items.find((i) => i.to !== '/' && isNavActive(pathname, i.to))
    if (!item) continue
    const rest = parts.slice(item.to.split('/').filter(Boolean).length)
    return [
      ...(group.heading ? [{ label: group.heading }] : []),
      { label: item.label, to: item.to },
      ...rest.map((seg) => ({ label: SEGMENT_LABELS[seg] ?? 'Detail' })),
    ]
  }
  return []
}
