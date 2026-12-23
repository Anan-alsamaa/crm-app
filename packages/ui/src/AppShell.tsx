import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { cn } from './cn.js';
import { useResizable } from './useResizable.js';
import { useIsDesktop } from './useMediaQuery.js';
import { CloseIcon, MenuIcon } from './Icon.js';

/*
 * AppShell — the responsive frame both portals share.
 *
 * Desktop (>= lg): a resizable side rail (drag handle on the trailing edge,
 * collapses to icons under ~140px) next to the main card. Identical to the
 * hand-rolled rail each portal used to carry.
 *
 * Mobile (< lg): the rail becomes an off-canvas drawer behind a top bar with a
 * hamburger toggle. The drawer slides from the start edge (flips for RTL),
 * locks body scroll, and closes on Esc, backdrop click, or nav activation.
 *
 * `<main>` is rendered in the same position in both branches, so swapping
 * between desktop and mobile chrome never remounts the page content.
 */

export interface AppShellRailContext {
  /** Where the rail is rendered: the desktop side rail or the mobile drawer. */
  variant: 'desktop' | 'mobile';
  /** Desktop rail collapsed to icons (width < 140). Always false in the mobile drawer. */
  collapsed: boolean;
  /** Call when a nav item activates so the mobile drawer closes. No-op on desktop. */
  onNavigate: () => void;
}

export interface AppShellProps {
  /** Rail content (brand + nav + footer), rendered into the desktop rail or mobile drawer. */
  rail: (ctx: AppShellRailContext) => ReactNode;
  /** Compact brand shown in the mobile top bar. */
  topBarBrand?: ReactNode;
  /** Optional trailing actions in the mobile top bar (e.g. a notification bell). */
  topBarActions?: ReactNode;
  /**
   * Optional desktop top navbar, rendered as a slim header above the content
   * card (right-aligned utility controls — notifications, sound, language, …).
   * No-op on mobile, where `topBarActions` already serves that role.
   */
  topBar?: ReactNode;
  /**
   * Optional horizontal primary nav, rendered as a second row directly under
   * `topBar` on desktop. Supplying it switches the desktop layout from "side
   * rail + content" to "two stacked bars + content": row 1 (`topBar`) becomes
   * the dark brand utility bar, row 2 (`navBar`) is the light nav band, and the
   * side rail is not rendered at all.
   *
   * `rail` is still required and still used — it backs the mobile drawer, which
   * keeps the vertical nav below `lg` where a horizontal bar cannot fit.
   */
  navBar?: ReactNode;
  /** localStorage key persisting the desktop rail width. */
  resizeStorageKey: string;
  /** Accessible label for the nav landmark. */
  navLabel: string;
  /** Accessible label for the hamburger toggle. */
  menuLabel: string;
  /** Accessible label for the close-drawer button. */
  closeLabel: string;
  children: ReactNode;
}

// Vertical gradient rather than a flat fill: the rail is the tallest surface on
// screen, and a single flat colour makes it read as a slab. Same hue top to
// bottom so it still reads as one brand surface.
/* NO position utility here (23 Dec 2026). `cn` only joins, so the drawer's
   `absolute` sat beside a `relative` from this list - and `.relative` comes
   later in the stylesheet, so it won: the drawer grew to its content, ignored
   `inset-y-0`, and its menu could never scroll on a phone. Each caller adds
   its own position. */
const RAIL_CLASS =
  'z-30 flex shrink-0 flex-col bg-gradient-to-b from-rail to-rail-deep text-rail-foreground';

export function AppShell({
  rail,
  topBarBrand,
  topBarActions,
  topBar,
  navBar,
  resizeStorageKey,
  navLabel,
  menuLabel,
  closeLabel,
  children,
}: AppShellProps) {
  const isDesktop = useIsDesktop();
  const [open, setOpen] = useState(false);
  const { width, dragging, bind } = useResizable({
    storageKey: resizeStorageKey,
    defaultWidth: 224,
    min: 64,
    max: 360,
  });

  // Lock body scroll + close on Esc while the mobile drawer is open.
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const mainCard = (marginClass: string) => (
    <main className={cn('flex-1 min-w-0 min-h-0 overflow-hidden', marginClass)}>{children}</main>
  );

  if (isDesktop) {
    const railNav = (
      <nav
        aria-label={navLabel}
        style={{ width }}
        className={cn(
          'relative',
          RAIL_CLASS,
          !dragging && 'transition-[width] duration-150 ease-out',
        )}
      >
        {rail({ variant: 'desktop', collapsed: width < 140, onNavigate: () => {} })}
        {/* Drag handle — 6px hit area on the trailing edge */}
        <div
          {...bind}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          className="group/handle absolute inset-y-0 end-0 w-1.5 -me-0.5 cursor-col-resize flex items-center justify-center"
        >
          <span
            aria-hidden
            className={cn(
              'h-12 w-0.5 rounded-full transition-colors duration-fast ease-out',
              dragging ? 'bg-primary' : 'bg-transparent group-hover/handle:bg-primary/40',
            )}
          />
        </div>
      </nav>
    );

    /*
     * Top-nav layout (AURA LIGHT): the masthead sits ON the canvas rather than
     * on a slab — no fill, no bottom border. Brand at the start, the
     * destinations CENTRED as pills, utilities at the end. That centring is
     * what makes the reference read as a product rather than as an admin tool:
     * the navigation is the page's spine, not a strip of links above it.
     *
     * `relative z-30` so a nav dropdown paints over the page content below
     * rather than being covered by stacking contexts inside it.
     */
    if (navBar) {
      return (
        <div className="flex h-full flex-col text-foreground">
          <header
            /* The environment badge finds this bar by name and renders INSIDE
               it (see EnvironmentBanner). Floating over the bar was what put a
               STAGING pill on top of two nav items; a slot in the flow cannot
               overlap anything, because the nav shrinks to make room. */
            data-app-topbar=""
            className="relative z-30 flex h-20 shrink-0 items-center gap-4 bg-ink px-5 text-ink-foreground shadow-[0_10px_30px_-18px_oklch(var(--shadow-color)/0.85)] sm:px-8"
          >
            <div className="shrink-0">{topBarBrand}</div>
            {/* The nav stays centred and the badge sits ABOVE it in the same
                cell, so it is centred on the bar rather than shunting the
                links sideways. A grid cell rather than a flex sibling for
                exactly that reason: siblings push, stacked cells do not.
                Both are centred, so they share one vertical axis, and the
                badge is lifted clear of the links: half the nav's 40px plus
                half the badge's 20px is 30px, which lands it exactly in the
                20px of clear bar above the nav. Measured, not guessed — a
                first attempt used 26px and clipped the links. */}
            <div className="grid min-w-0 flex-1 place-items-center">
              <nav
                aria-label={navLabel}
                className="col-start-1 row-start-1 flex min-w-0 items-center justify-center"
              >
                {navBar}
              </nav>
              <div
                data-env-slot=""
                className="col-start-1 row-start-1 -translate-y-[30px] empty:hidden"
              />
            </div>
            {topBar && <div className="flex shrink-0 items-center gap-2">{topBar}</div>}
          </header>
          <main className="app-aurora min-h-0 min-w-0 flex-1 overflow-hidden">{children}</main>
        </div>
      );
    }

    // With a top navbar: the content column carries a slim header above the
    // card. Without one: the card fills the column (legacy behaviour).
    if (topBar) {
      return (
        <div className="flex h-full text-foreground">
          {railNav}
          {/* Flat full-bleed content column: slim navbar with a hairline, then
              the page directly on the workspace surface — no floating card. */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* Line-free navbar: tonal separation only, no hairline. */}
            <header className="flex h-14 shrink-0 items-center bg-card/50 px-4 backdrop-blur">
              {topBar}
            </header>
            {/* Aurora workspace: drifting cyan/violet/magenta glows over the
                ink surface (defined as .app-aurora in each portal's css). */}
            <main className="app-aurora min-h-0 min-w-0 flex-1 overflow-hidden">{children}</main>
          </div>
        </div>
      );
    }

    return (
      <div className="flex h-full text-foreground">
        {railNav}
        {mainCard('')}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col text-foreground">
      {/* Mobile top bar */}
      <header className="flex h-14 shrink-0 items-center gap-2 bg-card px-3">
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={menuLabel}
          aria-expanded={open}
          aria-controls="app-mobile-nav"
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-foreground transition-colors duration-fast ease-out hover:bg-secondary active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <MenuIcon size={20} />
        </button>
        <div className="min-w-0 flex-1">{topBarBrand}</div>
        {topBarActions}
      </header>

      {mainCard('')}

      {/* Off-canvas drawer + backdrop — always mounted so it can transition;
          `invisible` removes it from the tab order and a11y tree when closed. */}
      <div className={cn('fixed inset-0 z-50', !open && 'pointer-events-none')}>
        <div
          aria-hidden
          onClick={() => setOpen(false)}
          className={cn(
            'absolute inset-0 bg-black/55 backdrop-blur-sm transition-opacity duration-medium ease-out',
            open ? 'opacity-100' : 'opacity-0',
          )}
        />
        <nav
          id="app-mobile-nav"
          aria-label={navLabel}
          className={cn(
            RAIL_CLASS,
            'absolute inset-y-0 start-0 w-[17rem] max-w-[85vw] rounded-none rounded-e-2xl',
            'transition-[transform,visibility] duration-slow ease-drawer',
            open ? 'translate-x-0 visible' : 'invisible -translate-x-full rtl:translate-x-full',
          )}
        >
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={closeLabel}
            className="absolute end-3 top-3 z-10 inline-flex h-8 w-8 items-center justify-center rounded-md text-rail-foreground/70 transition-colors duration-fast ease-out hover:bg-rail-active hover:text-rail-active-foreground active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            <CloseIcon size={18} />
          </button>
          {rail({ variant: 'mobile', collapsed: false, onNavigate: () => setOpen(false) })}
        </nav>
      </div>
    </div>
  );
}
