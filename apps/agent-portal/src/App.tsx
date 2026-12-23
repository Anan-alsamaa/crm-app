import { lazy, Suspense, useState, type ReactNode } from 'react';
import { BrowserRouter, Routes, Route, Navigate, NavLink, useLocation } from 'react-router-dom';
import { staffDisplayName } from '@yiji/shared-types';
import { useTranslation } from 'react-i18next';
import {
  AddTicketIcon,
  Avatar,
  ClockIcon,
  ErrorBoundary,
  InboxIcon,
  NewVersionBanner,
  SettingsIcon,
  SignOutIcon,
  Spinner,
  TicketIcon,
  Toaster,
  UsersIcon,
  cn,
  type AppShellRailContext,
} from '@yiji/ui';
import { RouteError } from './components/RouteError.js';
import { AgentShell } from './components/shell/AgentShell.js';
import { AuthProvider, useAuth } from './lib/auth/AuthContext.js';
import type { Privilege } from '@yiji/shared-types';
import { ProtectedRoute } from './lib/auth/ProtectedRoute.js';
import { Login } from './pages/Login.js';
import { ResetPassword, RESET_PASSWORD_PATH } from './pages/ResetPassword.js';
import { NotificationBell } from './features/notifications/NotificationBell.js';
import { HelpAssistant } from './features/help-assistant/HelpAssistant.js';
import { LanguageToggle } from './components/LanguageToggle.js';
import { BusyToggle } from './components/BusyToggle.js';
import { BranchMessageButton } from './features/branch-message/BranchMessage.js';
import { PageRefresh } from './components/PageRefresh.js';
import { SoundToggle } from './components/SoundToggle.js';
import { AppCommandPalette } from './components/AppCommandPalette.js';
import { AppKeyboardShortcuts } from './components/AppKeyboardShortcuts.js';
import { NewMessageSound } from './components/NewMessageSound.js';
import { ChatAlerts } from './components/ChatAlerts.js';
import { receivesChatAlerts } from './lib/chat-alerts.js';
import { AgentWhatsNew } from './features/whats-new/WhatsNew.js';

// Route pages are code-split so the initial bundle stays lean; each loads on
// first navigation behind the shared Suspense fallback below.
const Inbox = lazy(() => import('./pages/Inbox.js').then((m) => ({ default: m.Inbox })));
const TicketsPage = lazy(() =>
  import('./features/tickets/TicketsPage.js').then((m) => ({ default: m.TicketsPage })),
);
const NewTicketPage = lazy(() =>
  import('./features/tickets/NewTicketPage.js').then((m) => ({ default: m.NewTicketPage })),
);
const LateOrdersPage = lazy(() =>
  import('./features/late-orders/LateOrdersPage.js').then((m) => ({ default: m.LateOrdersPage })),
);
const CompensationCasesPage = lazy(() =>
  import('./features/compensation-cases/CompensationCasesPage.js').then((m) => ({
    default: m.CompensationCasesPage,
  })),
);
const MyCouponsPage = lazy(() =>
  import('./features/coupons/MyCouponsPage.js').then((m) => ({ default: m.MyCouponsPage })),
);
const AgentPerformancePage = lazy(() =>
  import('./features/performance/AgentPerformancePage.js').then((m) => ({
    default: m.AgentPerformancePage,
  })),
);
const PreferencesPage = lazy(() =>
  import('./features/notifications/PreferencesPage.js').then((m) => ({
    default: m.PreferencesPage,
  })),
);
const ContactsPage = lazy(() =>
  import('./features/contacts/ContactsPage.js').then((m) => ({ default: m.ContactsPage })),
);
const CompensationPage = lazy(() =>
  import('./features/compensation/CompensationPage.js').then((m) => ({
    default: m.CompensationPage,
  })),
);
const ContactProfilePage = lazy(() =>
  import('./features/contacts/ContactProfilePage.js').then((m) => ({
    default: m.ContactProfilePage,
  })),
);

interface NavItem {
  to: string;
  end?: boolean;
  label: string;
  icon: typeof InboxIcon;
  /** Shown only to a role holding this. Absent = every signed-in person. */
  requires?: Privilege;
}

interface NavSection {
  heading?: string;
  items: NavItem[];
}

/* Aurora nav: each item's icon sits in its own tinted tile. */
const NAV_TILES = [
  'bg-sky/25 text-sky',
  'bg-violet/25 text-violet',
  'bg-rose-400/25 text-rose-300',
  'bg-orange-400/25 text-orange-300',
  'bg-emerald-400/25 text-emerald-300',
];

/*
 * Top-nav icon tiles, keyed by route so a hue belongs to a destination rather
 * than to a position in the list.
 *
 * These are the LIGHT-band tiles and use the `--<hue>-tint` fills, not a low
 * alpha of the accent: `bg-sky/25` is 25% of a dark blue over white, which
 * reads grey (DESIGN.md, "Tint ramp"). The rail keeps its alpha tiles above
 * because there they sit on dark, where an alpha genuinely lightens.
 *
 * `--warning` is deliberately excluded. It is a light token by design, so
 * `text-warning` on `bg-warning-tint` measures 2.09:1 — under the 3:1 that
 * WCAG 1.4.11 wants for a non-text glyph. The four hues used here measure
 * 3.74 / 5.28 / 3.78 / 3.84:1.
 *
 * Preferences is intentionally neutral rather than a fifth hue: flattening the
 * rail's two sections into one bar would otherwise lose the Work/Account
 * boundary, and the muted tile plus the divider carry it instead.
 */

function Rail({ ctx, sections }: { ctx: AppShellRailContext; sections: NavSection[] }) {
  const { user, signOut } = useAuth();
  const { t } = useTranslation();
  const name = staffDisplayName(user, '');
  const isCollapsed = ctx.collapsed;

  return (
    <>
      {/* Brand */}
      <div
        className={cn(
          'flex h-14 items-center gap-2.5 shrink-0 border-b border-white/[0.06]',
          isCollapsed ? 'justify-center px-2' : 'px-3.5',
        )}
      >
        {/* The tile NAMES the product, so nothing beside it repeats it. What
            stays is which portal you are in, which the logo cannot tell you. */}
        {isCollapsed ? (
          <img src="/sara-crm-icon.svg" alt="Sara CRM" className="h-8 w-8 shrink-0 rounded-lg" />
        ) : (
          <div className="flex min-w-0 items-center gap-2.5 leading-tight">
            <img src="/sara-crm-icon.svg" alt="Sara CRM" className="h-9 w-9 shrink-0 rounded-lg" />
            <div className="min-w-0 truncate text-2xs text-rail-foreground/75">
              {t('app.workspace', { defaultValue: 'User workspace' })}
            </div>
          </div>
        )}
      </div>

      {/* Sections */}
      <div
        className={cn(
          'min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain py-3 space-y-4',
          isCollapsed ? 'px-2' : 'px-2.5',
        )}
      >
        {sections.map((sec, sIdx) => (
          <div key={sIdx}>
            {sec.heading && !isCollapsed && (
              <h3 className="mb-1 px-2 text-2xs font-semibold uppercase tracking-[0.12em] text-rail-foreground/70 whitespace-nowrap">
                {sec.heading}
              </h3>
            )}
            <ul className="space-y-0.5">
              {sec.items.map((it, iIdx) => (
                <li key={it.to}>
                  <NavLink
                    to={it.to}
                    end={it.end}
                    title={it.label}
                    onClick={ctx.onNavigate}
                    className={({ isActive }) =>
                      cn(
                        'group relative flex h-9 items-center rounded-lg text-sm',
                        'transition-[background-color,color,box-shadow] duration-fast ease-out',
                        'hover:bg-rail-active hover:text-rail-active-foreground',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60',
                        isActive
                          ? 'bg-rail-active font-semibold text-rail-active-foreground shadow-sm shadow-black/10'
                          : 'font-medium text-rail-foreground/85',
                        isCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2',
                      )
                    }
                  >
                    {({ isActive }) => (
                      <>
                        <span
                          className={cn(
                            'grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors duration-fast ease-out',
                            isActive
                              ? 'bg-primary text-primary-foreground'
                              : NAV_TILES[(sIdx * 2 + iIdx) % NAV_TILES.length],
                          )}
                        >
                          <it.icon size={14} />
                        </span>
                        {!isCollapsed && <span className="flex-1 truncate">{it.label}</span>}
                      </>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      {/* User footer */}
      <div
        className={cn(
          'shrink-0 border-t border-white/[0.06] py-2',
          isCollapsed ? 'px-2 space-y-1.5' : 'px-2.5 space-y-1',
        )}
      >
        {/* Utility controls (notifications bell, message-sound mute, language)
            live in the top navbar — see the AppShell `topBar` below. The rail
            footer is just the signed-in user + sign-out. */}
        <div
          className={cn(
            'flex items-center rounded-md',
            isCollapsed ? 'justify-center py-1' : 'gap-2 px-1 py-1',
          )}
        >
          <Avatar name={name} email={user?.email} size="sm" />
          {!isCollapsed && (
            <>
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-rail-active-foreground leading-tight">
                  {name || 'Agent'}
                </div>
                <div className="truncate text-2xs text-rail-foreground/70 leading-tight">
                  {user?.email ?? ''}
                </div>
              </div>
              <button
                type="button"
                onClick={signOut}
                aria-label={t('auth.signOut', { ns: 'common' })}
                title={t('auth.signOut', { ns: 'common' })}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-rail-foreground/70 transition-[background-color,color,transform] duration-fast ease-out hover:bg-rail-active hover:text-rail-active-foreground active:scale-[0.94]"
              >
                <SignOutIcon size={14} />
              </button>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/* RAPPORT PILL TABS (owner, 2026-10-22 - the admin console's tab, on the
 * agent's dark nav bar): the current destination is a LIGHT pill in ink type,
 * everything else light text on the bar. High contrast where you are, nothing
 * where you are not. */
const NAV_PILL =
  'relative flex h-10 items-center rounded-full px-3 text-[0.84375rem] font-semibold whitespace-nowrap 2xl:px-[17px] ' +
  'transition-[background-color,color,box-shadow] duration-fast ease-out ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background';
const NAV_PILL_ACTIVE = 'bg-background text-ink shadow-[0_8px_20px_-12px_oklch(0_0_0/0.6)]';
const NAV_PILL_IDLE =
  'text-ink-foreground/75 hover:bg-ink-foreground/[0.12] hover:text-ink-foreground';

/*
 * Horizontal primary nav — text pills in the floating top bar (the owner's
 * reference dashboards: rounded pills on a dark bar, no per-pill icon).
 *
 * The rail's sections flatten to a single row so every destination stays one
 * click away; the Work/Account boundary survives as a hairline divider. If a
 * viewport is too narrow for the row, the list scrolls sideways instead of
 * squishing the pills into ellipses (the scrollbar itself is hidden).
 */
function TopNav({ sections }: { sections: NavSection[] }) {
  const items = sections.flatMap((sec, sIdx) =>
    sec.items.map((it, iIdx) => ({ ...it, startsSection: sIdx > 0 && iIdx === 0 })),
  );
  return (
    <ul className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {items.map((it) => (
        <li key={it.to} className="flex items-center">
          {it.startsSection && (
            <span aria-hidden className="mx-1.5 h-5 w-px shrink-0 bg-ink-foreground/15" />
          )}
          <NavLink
            to={it.to}
            end={it.end}
            className={({ isActive }) => cn(NAV_PILL, isActive ? NAV_PILL_ACTIVE : NAV_PILL_IDLE)}
          >
            {it.label}
          </NavLink>
        </li>
      ))}
    </ul>
  );
}

/** The masthead brand: the logo tile, and nothing else. */
function MobileBrand() {
  return (
    /*
     * THE TILE ALONE, centred in the bar.
     *
     * There was a caption under it ("Admin console" / "User workspace") and it
     * was the thing that made this corner look unfinished: at 71px it was
     * WIDER than the 56px tile, so the block had a ragged right edge, and the
     * two together stood 69px tall in an 80px bar with nothing to breathe.
     *
     * It was also redundant. The masthead already names the portal on the
     * other side — the account chip reads "Admin" — and the browser tab says
     * "Sara CRM · Admin". Three statements of the same fact, and the worst-
     * looking one was load-bearing for nothing.
     *
     * Removing it settles the size question too. The caption was what defined
     * the block's width, so the tile can now be as large as the bar allows —
     * 64px in an 80px header, leaving an even 8px above and below — and the
     * block is still NARROWER than it was, which gives the nav back a few
     * pixels rather than taking any.
     */
    <img
      src="/sara-crm-icon.svg"
      alt="Sara CRM"
      /* No `rounded-*`: the artwork's corners are already cut and its radius is
         transparent, so rounding the element clips them a second time.
         44px (2026-10-22): the phone header is 56px, and the 64px tile hung
         out of the bottom of it. */
      className="h-11 w-11 shrink-0"
    />
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const location = useLocation();
  const { user, signOut, can } = useAuth();
  const displayName = staffDisplayName(user, 'Agent');
  const chatAlertsFor = receivesChatAlerts(user?.role?.name);
  // Command-palette open state is lifted here so the top-bar search trigger and
  // the Cmd/Ctrl+K shortcut both drive the one palette instance below.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const allSections: NavSection[] = [
    {
      heading: t('nav.work', { defaultValue: 'Work' }),
      items: [
        { to: '/', end: true, label: t('nav.inbox'), icon: InboxIcon, requires: 'use_chat' },
        {
          to: '/new-ticket',
          label: t('nav.addTicket', { defaultValue: 'Add ticket' }),
          icon: AddTicketIcon,
          requires: 'create_tickets',
        },
        { to: '/tickets', label: t('nav.tickets'), icon: TicketIcon, requires: 'view_tickets' },
        {
          /* Directly after Tickets (owner, 2026-09-21): a late order becomes a
             ticket or a coupon, so it reads as the queue that feeds the work
             beside it rather than as a second inbox. */
          to: '/late-orders',
          label: t('nav.lateOrders', { defaultValue: 'Late orders' }),
          icon: ClockIcon,
          // Its own switch now (owner, 2026-10-06); defaults to create_tickets.
          requires: 'work_late_orders',
        },
        {
          // The customer directory the inbox links into (owner, 2026-10-06:
          // its own switch; defaults to use_chat).
          to: '/contacts',
          label: t('nav.contacts', { defaultValue: 'Contacts' }),
          icon: UsersIcon,
          requires: 'view_contacts',
        },
        {
          to: '/performance',
          label: t('nav.performance', { defaultValue: 'Agent performance' }),
          icon: ClockIcon,
          // Its own switch (owner, 2026-10-15: not for the CEO); defaults to use_chat.
          requires: 'view_own_performance',
        },
        {
          // Asking for a coupon is its own switch (owner, 2026-10-06); it
          // defaults to the ticket privilege it used to follow.
          to: '/compensation',
          label: t('nav.compensation', { defaultValue: 'Compensation' }),
          icon: ClockIcon,
          // Seeing it is its own switch (owner, 2026-10-15: the CEO reads it).
          requires: 'view_coupon_queue',
        },
        {
          // Yiji V2 cases, decided without a ticket (owner, 17 Dec 2026).
          to: '/compensation-cases',
          label: t('nav.compensationCases', { defaultValue: 'Compensation cases' }),
          icon: ClockIcon,
          requires: 'approve_compensation_cases',
        },
      ],
    },
    {
      heading: t('nav.account', { defaultValue: 'Account' }),
      items: [
        {
          to: '/preferences',
          label: t('nav.preferences'),
          icon: SettingsIcon,
          // On for everyone by default; off for the CEO (owner, 2026-10-15).
          requires: 'view_preferences',
        },
      ],
    },
  ];
  // A hidden link is not a closed one — the routes below gate too — but a
  // nav that offers work a role cannot do is a nav that teaches people to
  // click and be refused.
  const sections: NavSection[] = allSections
    .map((s) => ({ ...s, items: s.items.filter((it) => !it.requires || can(it.requires)) }))
    .filter((s) => s.items.length > 0);
  // ONE floating bar (the owner's reference layout — no sidebars): brand at
  // the start, the flat nav pills in the middle, utilities at the end. The
  // rail still exists but only as the mobile drawer.
  return (
    /* What's new: inside the signed-in shell only, never over the login page. */
    <AgentWhatsNew>
      <AgentShell
        nav={<TopNav sections={sections} />}
        /* Count the headline numerals up on every page but the inbox, whose
           counters change on each poll and each chat switch. */
        animateMetrics={location.pathname !== '/'}
        utilities={
          <>
            {/* Desktop. Ready / Busy keeps its own coloured pill - it is a
                state the agent must read at a glance, not one more icon. */}
            <BusyToggle />
            <span className="agent-icon-btn px-1">
              <PageRefresh />
            </span>
            {/* Message a branch (owner, 26 Nov 2026) - renders nothing without
                send_branch_messages. */}
            <span className="agent-icon-btn empty:hidden">
              <BranchMessageButton />
            </span>
            <span className="agent-icon-btn">
              <NotificationBell />
            </span>
            <span className="agent-icon-btn">
              <HelpAssistant />
            </span>
            <span className="agent-icon-btn">
              <SoundToggle />
            </span>
            <span className="agent-icon-btn">
              <LanguageToggle />
            </span>
            <span className="agent-icon-btn hidden gap-2 py-1 pe-1 ps-1 sm:inline-flex">
              <Avatar name={displayName} email={user?.email} size="sm" />
              <span className="hidden max-w-[8rem] truncate text-xs font-semibold text-foreground min-[1600px]:inline">
                {displayName}
              </span>
              {/* Sign out lived in the rail footer, which desktop does not
                  render - without this there is no way out on desktop. */}
              <button
                type="button"
                onClick={signOut}
                aria-label={t('auth.signOut', { ns: 'common' })}
                title={t('auth.signOut', { ns: 'common' })}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[background-color,color] duration-fast ease-out hover:bg-secondary hover:text-foreground motion-safe:active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <SignOutIcon size={14} />
              </button>
            </span>
          </>
        }
        mobileRail={(ctx) => <Rail ctx={ctx} sections={sections} />}
        mobileBrand={<MobileBrand />}
        mobileActions={
          <div className="agent-utilities flex items-center gap-1.5 text-muted-foreground">
            {/* In the masthead, so it is on every page without thirty copies
                of it — thirty chances for one to be wired to the wrong
                thing. */}
            <BusyToggle />
            <PageRefresh />
            <BranchMessageButton />
            <NotificationBell />
            <HelpAssistant />
            <SoundToggle />
            <LanguageToggle />
          </div>
        }
        navLabel={t('nav.primary', { defaultValue: 'Primary navigation' })}
        menuLabel={t('nav.openMenu', { defaultValue: 'Open menu' })}
        closeLabel={t('nav.closeMenu', { defaultValue: 'Close menu' })}
      >
        <ErrorBoundary
          resetKeys={[location.pathname]}
          fallback={({ reset }) => <RouteError onRetry={reset} />}
        >
          <Suspense
            fallback={
              <div
                className="flex h-full items-center justify-center text-muted-foreground"
                aria-busy="true"
              >
                <Spinner size={20} label={t('actions.loading', { ns: 'common' })} />
              </div>
            }
          >
            {/* Keyed on the route so each page settles up into place once. */}
            <div key={location.pathname} className="h-full min-h-0 motion-safe:animate-rise-in">
              {children}
            </div>
          </Suspense>
        </ErrorBoundary>
      </AgentShell>
      <AppCommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      {/* Says so when this tab is running a build the server has replaced. */}
      <NewVersionBanner />
      <AppKeyboardShortcuts />
      <NewMessageSound />
      {/* New-chat alerts: WeCare roles only, always on (owner, 2026-10-22). */}
      {chatAlertsFor && <ChatAlerts />}
      <Toaster position="bottom" />
    </AgentWhatsNew>
  );
}

/**
 * HOME IS THE FIRST PAGE YOU CAN USE (owner, 2026-10-11).
 *
 * The inbox is home for everyone who chats. A display-only account - the TV
 * Screen role, which only shows Late orders on a wall - used to land on "You
 * do not have access to this page". Without chat access, go to the first page
 * this person may open instead.
 */
const HOME_FALLBACKS: ReadonlyArray<{ to: string; requires: Privilege }> = [
  { to: '/late-orders', requires: 'work_late_orders' },
  { to: '/tickets', requires: 'view_tickets' },
  { to: '/performance', requires: 'use_chat' },
  { to: '/contacts', requires: 'view_contacts' },
];
function HomeRoute({ children }: { children: ReactNode }) {
  const { user, can } = useAuth();
  if (!user || can('use_chat')) return <>{children}</>;
  const first = HOME_FALLBACKS.find((f) => can(f.requires));
  return first ? <Navigate to={first.to} replace /> : <>{children}</>;
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<Login />} />
          {/* Public: reached from the emailed Directus reset link (FR-001). */}
          <Route path={RESET_PASSWORD_PATH} element={<ResetPassword />} />
          <Route
            path="/"
            element={
              <HomeRoute>
                <ProtectedRoute requires="use_chat">
                  <Shell>
                    <Inbox />
                  </Shell>
                </ProtectedRoute>
              </HomeRoute>
            }
          />
          <Route
            path="/tickets"
            element={
              <ProtectedRoute requires="view_tickets">
                <Shell>
                  <TicketsPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/late-orders"
            element={
              /* Its own switch (owner, 2026-10-06); defaults to create_tickets,
                 since raising a ticket or a coupon is what this page DOES. */
              <ProtectedRoute requires="work_late_orders">
                <Shell>
                  <LateOrdersPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          {/* Top-level, not /tickets/new: it is its own nav entry, and nested
              under /tickets both items would light up at once. */}
          <Route
            path="/compensation-requests"
            element={
              <ProtectedRoute requires="create_tickets">
                <Shell>
                  <CompensationPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/performance"
            element={
              <ProtectedRoute requires="view_own_performance">
                <Shell>
                  <AgentPerformancePage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/new-ticket"
            element={
              <ProtectedRoute requires="create_tickets">
                <Shell>
                  <NewTicketPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/tickets/:ticketId"
            element={
              <ProtectedRoute requires="view_tickets">
                <Shell>
                  <TicketsPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/preferences"
            element={
              <ProtectedRoute requires="view_preferences">
                <Shell>
                  <PreferencesPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/contacts"
            element={
              <ProtectedRoute requires="view_contacts">
                <Shell>
                  <ContactsPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/contacts/:id"
            element={
              <ProtectedRoute requires="view_contacts">
                <Shell>
                  <ContactProfilePage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/compensation"
            element={
              <ProtectedRoute requires="view_coupon_queue">
                <Shell>
                  <MyCouponsPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/compensation-cases"
            element={
              <ProtectedRoute requires="approve_compensation_cases">
                <Shell>
                  <CompensationCasesPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route
            path="/compensation-requests/:id"
            element={
              <ProtectedRoute requires="create_tickets">
                <Shell>
                  <CompensationPage />
                </Shell>
              </ProtectedRoute>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
