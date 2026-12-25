import { useState } from 'react'
import { Link, useLocation } from 'react-router'
import { CreditCard, FileText, House, Menu, Wrench } from 'lucide-react'
import type { Session } from '@supabase/supabase-js'
import { portalSupabase } from '../lib/supabase-portal'

const NAV = [
  { to: '/portal', label: 'Home' },
  { to: '/portal/pay', label: 'Pay Now' },
  { to: '/portal/payments', label: 'Payment History' },
  { to: '/portal/lease', label: 'My Lease' },
  { to: '/portal/documents', label: 'Documents' },
  { to: '/portal/insurance', label: 'Insurance' },
  { to: '/portal/requests', label: 'Repairs' },
  { to: '/portal/account', label: 'Account' },
]

/** What a tenant opens the portal for, one thumb away on a phone. Everything else is under More. */
const PHONE_NAV = [
  { to: '/portal', label: 'Home', Icon: House },
  { to: '/portal/pay', label: 'Pay', Icon: CreditCard },
  { to: '/portal/requests', label: 'Repairs', Icon: Wrench },
  { to: '/portal/lease', label: 'Lease', Icon: FileText },
]
const MORE = NAV.filter((n) => !PHONE_NAV.some((p) => p.to === n.to))

/**
 * Tenant portal frame (prototype screen 4a): white header with the landlord name and a tab row.
 * On phones the eight tabs did not fit and most were hidden off the side, so a bar at the bottom replaces them.
 */
export function PortalShell({ session, children }: { session: Session; children: React.ReactNode }) {
  const { pathname } = useLocation()
  const [moreOpen, setMoreOpen] = useState(false)
  const onMorePage = MORE.some((n) => n.to === pathname)
  const phoneItem = (on: boolean) => `flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-xs ${on ? 'font-semibold text-navy' : 'text-muted-foreground'}`

  return (
    <div className="min-h-screen bg-ivory">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-4 sm:px-8 sm:pb-0">
          <div className="flex flex-col">
            <span className="font-display text-xl leading-tight text-navy">Oxford Realty Advisors</span>
            <span className="text-[11px] text-muted-foreground">Tenant portal</span>
          </div>
          <div className="flex items-center gap-3 text-sm">
            <span className="hidden font-mono text-xs text-muted-foreground sm:inline">{session.user.email}</span>
            <button
              type="button"
              onClick={() => portalSupabase.auth.signOut()}
              className="rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-navy"
            >
              Sign out
            </button>
          </div>
        </div>
        <nav aria-label="Portal" className="mx-auto hidden max-w-6xl gap-6 overflow-x-auto px-8 text-sm sm:flex">
          {NAV.map(({ to, label }) => {
            const active = pathname === to
            return (
              <Link
                key={to}
                to={to}
                aria-current={active ? 'page' : undefined}
                className={`whitespace-nowrap border-b-2 py-3 transition-colors ${
                  active ? 'border-navy font-semibold text-navy' : 'border-transparent text-muted-foreground hover:text-navy'
                }`}
              >
                {label}
              </Link>
            )
          })}
        </nav>
      </header>
      {moreOpen && <div aria-hidden="true" className="fixed inset-0 z-30 bg-navy/20 sm:hidden" onClick={() => setMoreOpen(false)} />}
      <main className="mx-auto w-full max-w-6xl px-4 pb-24 pt-6 sm:px-8 sm:py-9">{children}</main>
      <nav aria-label="Portal, phone" onKeyDown={(e) => { if (e.key === 'Escape') setMoreOpen(false) }} className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card pb-[env(safe-area-inset-bottom)] sm:hidden">
        {moreOpen && (
          <div id="portal-more" className="border-b border-border px-4 py-2">
            {MORE.map(({ to, label }) => (
              <Link key={to} to={to} onClick={() => setMoreOpen(false)} aria-current={pathname === to ? 'page' : undefined}
                className={`flex min-h-12 items-center text-sm ${pathname === to ? 'font-semibold text-navy' : 'text-foreground'}`}>{label}</Link>
            ))}
          </div>
        )}
        <div className="flex">
          {PHONE_NAV.map(({ to, label, Icon }) => (
            <Link key={to} to={to} onClick={() => setMoreOpen(false)} aria-current={pathname === to ? 'page' : undefined} className={phoneItem(pathname === to)}>
              <Icon aria-hidden="true" className="h-5 w-5" />{label}
            </Link>
          ))}
          <button type="button" aria-expanded={moreOpen} aria-controls={moreOpen ? 'portal-more' : undefined} onClick={() => setMoreOpen((o) => !o)} className={phoneItem(moreOpen || onMorePage)}>
            <Menu aria-hidden="true" className="h-5 w-5" />More
          </button>
        </div>
      </nav>
    </div>
  )
}
