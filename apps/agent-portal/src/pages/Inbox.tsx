import type { TFunction } from 'i18next';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  Avatar,
  Button,
  ConfirmDialog,
  cn,
  ConversationPlaceholderArt,
  ErrorState,
  formatRelative,
  GhostSelect,
  InboxEmptyArt,
  Pill,
  ResizeHandle,
  SectionCard,
  SelectMenu,
  Skeleton,
  StatCard,
  toast,
  useIsDesktop,
  useNow,
  useResizable,
} from '@yiji/ui';
import {
  SOCKET_EVENTS,
  normaliseConversationStatus,
  displayContactName,
  type ConversationStatus,
  type Priority,
} from '@yiji/shared-types';
import { StartChatDialog } from '../features/inbox/StartChatDialog.js';
import {
  conversationIdsForOrder,
  INBOX_PAGE_SIZE,
  useConversations,
  useConversationsTotal,
  useDeleteConversation,
  useInboxCounts,
  useConversationPreviews,
  markPreviewDirty,
  statusPatch,
  useUpdateConversation,
  useAddTagToConversation,
  usePrefetchInboxOrders,
  useTags,
  type InboxFilters,
} from '../features/inbox/api.js';
import { ConversationView } from '../features/conversation/ConversationView.js';
import { useAuth } from '../lib/auth/AuthContext.js';
import { getSocket } from '../lib/socket.js';
import { useVendorDirectory } from '../lib/vendors.js';

const STATUSES: ConversationStatus[] = ['open', 'solved'];
const PRIORITIES: Priority[] = ['low', 'medium', 'high', 'urgent'];

const STATUS_TONE: Record<ConversationStatus, 'success' | 'primary'> = {
  open: 'success',
  solved: 'primary',
};

/**
 * The three tiles pick ONE view, not a combination (owner, 2026-09-09).
 *
 * They read as a mutually exclusive set — three identical chips in a row — so
 * lighting a second one looked like the first was stuck, and pressing UNREAD
 * while OPEN was on could produce an empty list that read as broken. They sit
 * on three different columns (`status`, `priority`, `unread`), so "one at a
 * time" has to be spelled out: every tile resets the other two, then applies
 * its own.
 */
const CLEAR_TILES = { status: 'all', priority: 'all', unread: false } as const;

async function broadcast(conversationId: string): Promise<void> {
  const socket = await getSocket();
  socket.emit(SOCKET_EVENTS.conversationUpdated, { conversationId });
}

/**
 * One of the three tiles above the conversation list.
 *
 * Declared at module scope ON PURPOSE. It used to be defined inside the page's
 * render, which makes it a NEW component type on every render — so React could
 * not match it to the previous tree and tore all three tiles down and rebuilt
 * them on every click. The press animation restarted mid-press, focus was lost,
 * and the strip visibly flickered while filtering. Nothing about the markup was
 * wrong; where it was declared was.
 */
function InboxStat({
  label,
  value,
  tone,
  onClick,
  active = false,
  t,
}: {
  label: string;
  value: number;
  tone: 'default' | 'pink' | 'primary';
  onClick?: () => void;
  /** This tile's filter is the one currently applied. */
  active?: boolean;
  /** Injected: this lives outside the page, so it cannot close over `t`. */
  t: TFunction;
}) {
  /*
   * A tile counting ZERO cannot usefully be clicked.
   *
   * Reported from staging: pressing UNREAD (showing 0) emptied the list, and
   * pressing OPEN afterwards left it empty — which reads as the buttons being
   * broken. They were not: nothing was unread, so `unread AND open` is
   * correctly the empty set. But an enabled control whose only possible
   * outcome is "nothing matches" is a trap, and the fix is to stop offering
   * the click rather than to explain the result afterwards.
   *
   * Disabled rather than hidden: the COUNT is still information worth showing
   * — "0 urgent" is a thing an agent wants to see — and a tile that vanishes
   * and reappears makes the strip jump.
   */
  const selectable = value > 0 || active;
  return (
    // Boxed mini-tile with a status dot by the label — the KPI
    // grammar of the reference boards, shrunk to the list header.
    <button
      type="button"
      onClick={selectable ? onClick : undefined}
      disabled={!selectable}
      className={cn(
        'flex flex-1 flex-col gap-0.5 rounded-2xl bg-secondary/60 px-3 py-2.5 text-start ring-1 ring-inset ring-foreground/[0.06]',
        'transition-[background-color,box-shadow,transform] duration-fast ease-out',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        selectable ? 'hover:bg-secondary active:scale-[0.98]' : 'cursor-not-allowed opacity-55',
        active && 'bg-primary/[0.09] ring-primary/40 hover:bg-primary/[0.12]',
      )}
      aria-pressed={onClick && selectable ? active : undefined}
      title={
        !selectable
          ? t('inbox.noneToFilter', {
              label,
              defaultValue: 'No {{label}} chats to filter by',
            })
          : active
            ? t('inbox.clearFilter', { defaultValue: 'Click again to clear this filter' })
            : /* Not "adds to": the tiles replace each other now, and a tooltip
                 promising otherwise is worse than none. */
              t('inbox.replaceFilter', {
                defaultValue: 'Shows only these',
              })
      }
    >
      <span
        className={cn(
          'text-lg font-extrabold tabular-nums tracking-[-0.03em]',
          tone === 'pink' && 'text-magenta',
          tone === 'primary' && 'text-primary',
          tone === 'default' && 'text-foreground',
        )}
      >
        {value}
      </span>
      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <span
          aria-hidden
          className={cn(
            'h-1.5 w-1.5 shrink-0 rounded-full',
            tone === 'pink' && 'bg-magenta',
            tone === 'primary' && 'bg-primary',
            tone === 'default' && 'bg-success',
          )}
        />
        <span className="truncate">{label}</span>
      </span>
    </button>
  );
}

export function Inbox() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  /*
   * A TICKING CLOCK, so "39m" does not freeze.
   *
   * `formatRelative` reads the time when it is CALLED; nothing re-rendered
   * these rows, so an agent working in another tab returned to an inbox still
   * showing the ages it had when they left — a chat waiting five minutes read
   * as one, and only a manual refresh corrected it (owner, 2026-09-15).
   * Referencing `now` in the render makes every tick redraw the timestamps.
   */
  const now = useNow();
  const isDesktop = useIsDesktop();
  const list = useResizable({
    storageKey: 'yiji.agent.inboxWidth',
    defaultWidth: 340,
    min: 288,
    max: 480,
  });
  const { user, can } = useAuth();
  // Each its own switch (owner, 2026-10-06); see OWNER_PRIVILEGE_DEFAULTS.
  const canBulkEdit = can('bulk_edit_chats');
  const canDeleteChats = can('delete_chats');
  const canSelect = canBulkEdit || canDeleteChats;

  /*
   * THE QUEUE IS NOT A FILTER — it is what this screen IS.
   *
   * Only `sort` is seeded here. The queue itself is applied by the effect
   * below, once `user.id` exists; `buildFilter` drops the clause when it has no
   * id, so seeding it eagerly would show every chat for one frame.
   *
   * History, because this line has moved three times in two days and each move
   * had a reason:
   *   status: 'open'      removed 2026-09-13 — it hid solved chats an agent was
   *                       still being asked about.
   *   assignment: 'mine'  removed the same day, then RESTORED 2026-09-14 as
   *                       unconditional. Removing it was the wrong half of the
   *                       fix: the real bug was server-side, where a duplicate
   *                       unrestricted permission row let every agent read every
   *                       chat. With that closed, "mine" is simply the truth of
   *                       what an agent may open.
   */
  const [filters, setFilters] = useState<InboxFilters>({
    sort: 'recent',
  });
  /*
   * AN AGENT WORKS THEIR OWN QUEUE; A WeCare ADMIN SEES EVERYTHING.
   *
   * The control is gone for everybody — nobody chooses a scope any more — but
   * the SCOPE ITSELF still depends on who you are. `view_all_chats` is held by
   * WeCare Admin, Supervisor, Viewer and the managers, never by WeCare Agent.
   *
   * Pinning every account to 'mine' (as this did for a few hours on 2026-09-14)
   * removed the control correctly and took the admin's oversight with it: the
   * API returned all 9 chats and the inbox then filtered 5 of them back out
   * client-side. Removing a control is not the same as removing a capability.
   *
   * Applied as an effect, not as initial state, because both `user.id` and the
   * privileges resolve after the first render; `buildFilter` drops the clause
   * when it has no id, so seeding it would show every chat for a frame.
   */
  const seesAllChats = can('view_all_chats');
  useEffect(() => {
    setFilters((f) => {
      const want = seesAllChats ? undefined : 'mine';
      return f.assignment === want ? f : { ...f, assignment: want };
    });
  }, [seesAllChats]);
  /* Whether ANYTHING is narrowing the list. Used to tell "there are none"
     apart from "none match", which is the difference between an empty inbox
     and an inbox that looks broken. */
  /* `assignment` is deliberately NOT counted: it is always 'mine' and cannot
     be cleared, so counting it would render "Clear filters" permanently and
     offer to clear something that is not a choice. */
  /* Vendor (MV-4): offered, and applied, only when 2+ vendors are active. A
     choice left over from when a second vendor was live must not keep
     narrowing the inbox once it is gone. */
  const vendors = useVendorDirectory();
  const vendorFilter =
    vendors.show && filters.vendor && vendors.options.some((v) => v.id === filters.vendor)
      ? filters.vendor
      : undefined;
  const anyFilterOn =
    (filters.status ?? 'all') !== 'all' ||
    (filters.priority ?? 'all') !== 'all' ||
    !!vendorFilter ||
    !!filters.search?.trim();

  // Order-id search runs as its own query because the order lives on the
  // ticket, not the conversation. Kept separate from the list query so a slow
  // or failed ticket lookup degrades to a name/phone search instead of
  // emptying the inbox.
  const orderTerm = (filters.search ?? '').trim();
  const orderMatches = useQuery({
    // `\d`, a DIGIT — this was `/d/`, the letter, so the lookup only ran for a
    // search containing the letter "d" and no order id in the system has one.
    // Every numeric search silently skipped the fallback and the agent was told
    // the chat did not exist.
    enabled: /\d/.test(orderTerm),
    queryKey: ['conversations-by-order', orderTerm],
    staleTime: 30_000,
    queryFn: () => conversationIdsForOrder(orderTerm),
  });
  /* A SEARCH REACHES EVERY CHAT for roles with search_all_chats (owner, 2 Dec
     2026: supervisors must find, check and close open chats that are not
     theirs). The list without a search keeps its normal scope. */
  const searchesAll = can('search_all_chats') && !!(filters.search ?? '').trim();
  const listFilters: InboxFilters = {
    ...filters,
    ...(searchesAll ? { assignment: undefined } : {}),
    vendor: vendorFilter,
    orderConversationIds: orderMatches.data ?? [],
    currentUserId: user?.id,
    // So a chat handed to this agent's SHIFT shows up in "mine", not only in
    // "all conversations" where nobody working a queue is looking.
    currentTeamId: user?.team ?? null,
  };
  /*
   * ONE WINDOW AT A TIME (2026-11-01): the newest INBOX_PAGE_SIZE matching
   * chats, and "Load more" for the next. Any change of filter starts again
   * from the first window.
   */
  const [page, setPage] = useState(INBOX_PAGE_SIZE);
  const filtersKey = JSON.stringify(listFilters);
  useEffect(() => setPage(INBOX_PAGE_SIZE), [filtersKey]);
  const conversations = useConversations(listFilters, { page });
  const total = useConversationsTotal(listFilters);
  const loaded = conversations.data?.length ?? 0;
  const hasMore = loaded >= page && (total.data === undefined || total.data > loaded);
  /**
   * The stat tiles read from the INBOX, not from the filtered list. Counting
   * `conversations.data` meant clicking a tile filtered the list, recounted
   * over the result and reported zero for all three — after which nothing could
   * be clicked back and every search looked broken.
   */
  const counts = useInboxCounts({
    assignment: filters.assignment,
    currentUserId: user?.id,
    currentTeamId: user?.team ?? null,
    // The tiles count what the vendor filter shows (MV-7); undefined with one vendor.
    vendor: vendorFilter,
  });
  const previews = useConversationPreviews(conversations.data ?? []);
  // WhatsApp-style second line: the last real message, not a repeat of the
  // name/phone/email. "You:" prefixes agent replies; an image/file-only message
  // shows an attachment label. Shared by the list rows and the welcome pane's
  // Recent activity so both read the same.
  const previewFor = (id: string): string => {
    const pv = previews.data?.[id];
    if (!pv)
      return previews.isLoading
        ? ''
        : t('inbox.noMessagesYet', { defaultValue: 'No messages yet' });
    // A withdrawn last reply (EMA-33) says so, with no "You:" — nothing was said.
    if (pv.deleted) return t('inbox.messageDeleted', { defaultValue: 'This message was deleted' });
    const body = pv.hasAttachment
      ? t('inbox.attachmentPreview', { defaultValue: 'Attachment' })
      : (pv.content ?? '');
    /* No "You:" on the automatic welcome (owner, 2026-10-06): the agent did not
       write it, and the prefix would read as though the chat were answered. */
    return pv.sender_type === 'agent' && !pv.automated
      ? `${t('inbox.youPrefix', { defaultValue: 'You:' })} ${body}`
      : body;
  };
  const tags = useTags();
  const prefetchOrders = usePrefetchInboxOrders();
  const [selected, setSelected] = useState<string | null>(null);
  /* Whether the "start a chat" dialog is open (EMA-10). */
  const [composing, setComposing] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  /** The bulk-delete confirmation. Deleting chats is irreversible. */
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Deep-link support: /?conv=<id> opens that conversation (used by the
  // command palette and AI semantic-search results).
  const [searchParams] = useSearchParams();
  const convParam = searchParams.get('conv');
  useEffect(() => {
    if (convParam) setSelected(convParam);
  }, [convParam]);
  const update = useUpdateConversation();
  const removeConversation = useDeleteConversation();
  const addTag = useAddTagToConversation();

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    void (async () => {
      const socket = await getSocket();
      if (cancelled) return;
      /*
       * ONE RELOAD PER BURST (owner, 2026-10-11: Directus at 100% CPU). Every
       * message anywhere reaches every agent; reloading the whole list on each
       * one was ~3,000 full reads in 6 hours. Events within 1.5 s share one
       * reload, and the previews re-read ONLY the chats the events named.
       */
      let pending: ReturnType<typeof setTimeout> | null = null;
      const onActivity = (payload?: { conversationId?: string }) => {
        if (payload?.conversationId) markPreviewDirty(qc, payload.conversationId);
        if (pending) return;
        pending = setTimeout(() => {
          pending = null;
          void qc.invalidateQueries({ queryKey: ['conversations'] });
          void qc.invalidateQueries({ queryKey: ['conversation-previews'] });
        }, 1_500);
      };
      socket.on(SOCKET_EVENTS.inboxActivity, onActivity);
      /*
       * A RECONNECT MEANS WE MISSED SOMETHING. REFETCH.
       *
       * `inbox:activity` is a live push: an agent whose socket was down when a
       * customer wrote never receives it, and nothing ever tells them. The
       * socket reconnects perfectly — token refreshed, rooms rejoined — and the
       * inbox stays frozen on whatever it held before the drop. The chat is in
       * the database, assigned, waiting, and invisible.
       *
       * That gap is opened by anything that breaks a websocket: a gateway
       * deploy, a laptop sleeping, a lift, hotel wifi. It surfaced as a
       * customer message that reached nobody for a full minute, until the
       * 60-second routing ladder fired and re-assigned the chat (owner,
       * 2026-09-16, during a deploy that was replacing the gateway).
       *
       * Socket.IO fires `connect` on the FIRST connection as well as every
       * reconnection, so this also covers a portal opened while the gateway was
       * briefly unreachable. Refetching an inbox that is already current costs
       * one cached query and nothing else.
       */
      socket.on('connect', onActivity);
      cleanup = () => {
        socket.off(SOCKET_EVENTS.inboxActivity, onActivity);
        socket.off('connect', onActivity);
        if (pending) clearTimeout(pending);
      };
    })();
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [qc]);

  useEffect(() => setChecked(new Set()), [filters]);

  const allIds = useMemo(
    () => new Set((conversations.data ?? []).map((c) => c.id)),
    [conversations.data],
  );
  const allChecked = checked.size > 0 && checked.size === allIds.size;
  const someChecked = checked.size > 0;

  const toggleOne = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () => setChecked(allChecked ? new Set() : new Set(allIds));

  const bulkSetStatus = async (status: ConversationStatus) => {
    const ids = [...checked];
    try {
      const patch = statusPatch(status);
      await Promise.all(ids.map((id) => update.mutateAsync({ id, patch })));
      await Promise.all(ids.map(broadcast));
      setChecked(new Set());
      toast.success(t('inbox.bulkStatusDone', { count: ids.length }));
    } catch {
      toast.error(t('errors.updateFailed', { ns: 'common' }));
    }
  };
  /**
   * DELETE the selected chats — Administrator only, and irreversible.
   *
   * Sequential, not `Promise.all`: a partial failure halfway through a
   * parallel batch leaves nobody able to say which chats survived. One at a
   * time means the count reported is the count actually deleted.
   *
   * Directus is the boundary — no app role holds `conversations.delete`, so
   * this answers 403 for everyone but the owner however the button is reached.
   */
  const bulkDelete = async () => {
    const ids = [...checked];
    let done = 0;
    try {
      for (const id of ids) {
        await removeConversation.mutateAsync(id);
        done += 1;
      }
      setChecked(new Set());
      // The open chat may be one of the deleted ones; clearing it avoids a
      // detail pane pointing at a row that no longer exists.
      if (selected && ids.includes(selected)) setSelected(null);
      toast.success(
        t('inbox.bulkDeleteDone', { count: done, defaultValue: '{{count}} chats deleted.' }),
      );
    } catch {
      // Say how far it got. "Failed" alone would leave an administrator unsure
      // whether anything was removed.
      toast.error(
        done > 0
          ? t('inbox.bulkDeletePartial', {
              count: done,
              defaultValue: 'Deleted {{count}}, then stopped — the rest are untouched.',
            })
          : t('errors.updateFailed', { ns: 'common' }),
      );
      void conversations.refetch();
    }
    setConfirmDelete(false);
  };

  const bulkAddTag = async (tagId: string) => {
    const ids = [...checked];
    try {
      await Promise.all(ids.map((id) => addTag.mutateAsync({ conversationId: id, tagId })));
      await Promise.all(ids.map(broadcast));
      setChecked(new Set());
      toast.success(t('inbox.bulkTagDone', { count: ids.length }));
    } catch {
      toast.error(t('errors.updateFailed', { ns: 'common' }));
    }
  };

  const statusDisplay =
    filters.status && filters.status !== 'all'
      ? t(`status.${filters.status}`, { ns: 'common' })
      : t('inbox.allStatuses');
  const priorityDisplay =
    filters.priority && filters.priority !== 'all'
      ? t(`priority.${filters.priority}`, { ns: 'common' })
      : t('inbox.allPriorities');
  const sortDisplay = t(
    `inbox.sort${(filters.sort ?? 'recent').charAt(0).toUpperCase()}${(filters.sort ?? 'recent').slice(1)}`,
    { defaultValue: filters.sort ?? 'recent' },
  );

  // Single-column on mobile: the list and the conversation view swap places.
  // On desktop they sit side by side.
  const showList = isDesktop || selected === null;
  const showConversation = isDesktop || selected !== null;

  return (
    <div className="agent-gutter flex h-full gap-3 pb-3 pt-1">
      {showList && (
        <aside
          className={cn(
            'relative flex shrink-0 flex-col overflow-hidden rounded-2xl bg-card shadow-soft ring-1 ring-foreground/[0.06]',
            !isDesktop && 'w-full',
          )}
          style={isDesktop ? { width: list.width } : undefined}
        >
          {/* Header */}
          <div className="flex shrink-0 items-center gap-2 px-5 pt-5">
            <h2 className="text-[1.625rem] font-semibold leading-tight tracking-[-0.025em] text-foreground rtl:text-[1.375rem] rtl:tracking-normal">
              {t('inbox.title')}
            </h2>
            <span className="rounded-full bg-secondary px-2 py-0.5 text-2xs font-semibold tabular-nums text-muted-foreground ring-1 ring-inset ring-foreground/[0.06]">
              {total.data ?? loaded}
            </span>
          </div>

          {/* Stats strip — quick glance at what's burning. Clickable to filter. */}
          {(() => {
            const openCount = counts.data?.open ?? 0;
            const urgentCount = counts.data?.urgent ?? 0;
            const unreadCount = counts.data?.unread ?? 0;
            return (
              // px-4 so the tile rings share a start edge with the search field
              // below — three different left edges read as clutter in a 340px rail.
              <div className="mt-3 flex gap-1.5 px-4">
                <InboxStat
                  t={t}
                  label={t('inbox.stats.open', { defaultValue: 'open' })}
                  value={openCount}
                  tone="default"
                  active={filters.status === 'open'}
                  onClick={() =>
                    setFilters((f) => ({
                      ...f,
                      ...CLEAR_TILES,
                      status: f.status === 'open' ? 'all' : 'open',
                    }))
                  }
                />
                <InboxStat
                  t={t}
                  label={t('inbox.stats.urgent', { defaultValue: 'urgent' })}
                  value={urgentCount}
                  tone="pink"
                  active={filters.priority === 'urgent'}
                  onClick={() =>
                    setFilters((f) => ({
                      ...f,
                      ...CLEAR_TILES,
                      priority: f.priority === 'urgent' ? 'all' : 'urgent',
                    }))
                  }
                />
                {/* Unread was the odd one out: a button that looked identical
                    to its two neighbours and did nothing at all when clicked.
                    It now filters on the same column it counts. */}
                <InboxStat
                  t={t}
                  label={t('inbox.stats.unread', { defaultValue: 'unread' })}
                  value={unreadCount}
                  tone="primary"
                  active={filters.unread === true}
                  onClick={() => setFilters((f) => ({ ...f, ...CLEAR_TILES, unread: !f.unread }))}
                />
              </div>
            );
          })()}

          {/* One tile at a time, so this line names a single view rather than a
              combination. It stays because the CLEAR is the affordance that was
              missing — pressing the lit tile again also works, but nothing said
              so. The `+` join is kept for the moment a filter is set from
              somewhere other than these tiles. */}
          {(filters.status === 'open' || filters.priority === 'urgent' || filters.unread) && (
            <div className="mt-2 flex items-center gap-2 px-4 text-xs text-muted-foreground">
              <span>
                {t('inbox.filtersApplied', {
                  defaultValue: 'Showing: {{list}}',
                  list: [
                    filters.status === 'open' && t('inbox.stats.open', { defaultValue: 'open' }),
                    filters.priority === 'urgent' &&
                      t('inbox.stats.urgent', { defaultValue: 'urgent' }),
                    filters.unread && t('inbox.stats.unread', { defaultValue: 'unread' }),
                  ]
                    .filter(Boolean)
                    .join(' + '),
                })}
              </span>
              <button
                type="button"
                data-text-action=""
                className="font-semibold text-primary"
                onClick={() =>
                  setFilters((f) => ({ ...f, status: 'all', priority: 'all', unread: false }))
                }
              >
                {t('inbox.clearAll', { defaultValue: 'Clear' })}
              </button>
            </div>
          )}

          {/* Search + ghost filter row — mt-3 keeps the same breath between the
              stat tiles above and the search field as between title and tiles. */}
          <div className="mt-3 space-y-2 px-4 pb-3">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <svg
                  aria-hidden
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="pointer-events-none absolute start-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                >
                  <circle cx="7" cy="7" r="4.5" />
                  <path d="m10.5 10.5 3 3" />
                </svg>
                <input
                  type="search"
                  aria-label={t('inbox.search')}
                  placeholder={t('inbox.search')}
                  className="block h-10 w-full rounded-full border-none bg-input ps-9 pe-3 text-sm text-foreground ring-1 ring-inset ring-foreground/[0.14] placeholder:text-muted-foreground hover:ring-foreground/25 focus:outline-none focus:ring-2 focus:ring-primary/50 text-start transition-[box-shadow] duration-fast ease-out"
                  value={filters.search ?? ''}
                  onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
                />
              </div>
              {/*
                START A CHAT WITH A CUSTOMER WHO HAS NOT WRITTEN TO US (EMA-10).

                Beside the search box, because both answer "find me this
                customer" — one among the chats that exist, the other when none
                does. A `+` rather than a labelled button: the column is 320px
                and a word here would crowd the filters below it.

                Gated on `start_chats` (owner, 2026-10-06), whose default is the
                gateway's `CHAT_INITIATE_ROLES`. The ENDPOINT still checks, which
                is the check that matters — an outbound message to a customer
                must not be reachable by un-hiding a button.
              */}
              {can('start_chats') && (
                <button
                  type="button"
                  onClick={() => setComposing(true)}
                  aria-label={t('inbox.startChat.title', { defaultValue: 'Start a chat' })}
                  title={t('inbox.startChat.title', { defaultValue: 'Start a chat' })}
                  data-press=""
                  className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground shadow-[0_8px_18px_-10px_oklch(var(--primary))] transition-colors duration-fast ease-out hover:bg-primary-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2"
                >
                  <svg
                    aria-hidden
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    className="h-4 w-4"
                  >
                    <path d="M8 3.5v9M3.5 8h9" />
                  </svg>
                </button>
              )}
            </div>
            {/* One quiet cluster, same anatomy as the conversation toolbar's
                property group, so the selects read as one filter control. */}
            <div className="flex flex-wrap items-center gap-0.5 rounded-[1.25rem] bg-secondary/70 p-1 ring-1 ring-inset ring-foreground/[0.06]">
              {/* The Mine/All control is GONE, for every role. It had one
                  honest position — your own queue — and the other showed
                  chats the API will not return anyway. */}
              <GhostSelect
                size="sm"
                value={filters.status ?? 'all'}
                display={statusDisplay}
                aria-label={t('inbox.allStatuses')}
                onChange={(v) =>
                  setFilters((f) => ({ ...f, status: v as ConversationStatus | 'all' }))
                }
                options={[
                  { value: 'all', label: t('inbox.allStatuses') },
                  ...STATUSES.map((s) => ({
                    value: s,
                    label: t(`status.${s}`, { ns: 'common' }),
                  })),
                ]}
              />
              <GhostSelect
                size="sm"
                value={filters.priority ?? 'all'}
                display={priorityDisplay}
                aria-label={t('inbox.allPriorities')}
                onChange={(v) => setFilters((f) => ({ ...f, priority: v as Priority | 'all' }))}
                options={[
                  { value: 'all', label: t('inbox.allPriorities') },
                  ...PRIORITIES.map((p) => ({
                    value: p,
                    label: t(`priority.${p}`, { ns: 'common' }),
                  })),
                ]}
              />
              {vendors.show && (
                <GhostSelect
                  size="sm"
                  value={vendorFilter ?? 'all'}
                  aria-label={t('inbox.allVendors', { defaultValue: 'All vendors' })}
                  onChange={(v) =>
                    setFilters((f) => ({ ...f, vendor: v === 'all' ? undefined : v }))
                  }
                  options={[
                    { value: 'all', label: t('inbox.allVendors', { defaultValue: 'All vendors' }) },
                    ...vendors.options.map((v) => ({ value: v.id, label: v.name })),
                  ]}
                />
              )}
              <GhostSelect
                size="sm"
                value={filters.sort ?? 'recent'}
                display={sortDisplay}
                aria-label={t('inbox.sort', { defaultValue: 'Sort' })}
                onChange={(v) => setFilters((f) => ({ ...f, sort: v as InboxFilters['sort'] }))}
                options={[
                  { value: 'recent', label: t('inbox.sortRecent') },
                  { value: 'oldest', label: t('inbox.sortOldest') },
                  { value: 'priority', label: t('inbox.sortPriority') },
                ]}
              />
            </div>
          </div>

          {/* Bulk toolbar — pill-shaped, floats, no border bands. bg-primary/10,
              not bg-primary-subtle: that token embeds its own alpha, so the
              <alpha-value> expansion is invalid CSS and the fill paints NOTHING
              (the design-law token-alpha trap). Jade wash + jade hairline. */}
          {someChecked && canSelect && (
            <div className="mx-4 mb-2 flex flex-wrap items-center gap-1.5 rounded-[1.25rem] bg-card px-3 py-2 text-xs shadow-[inset_0_0_0_1px_oklch(var(--primary)/0.18),0_12px_28px_-22px_oklch(var(--shadow-color)/0.5)] animate-fade-in">
              <span className="me-1 inline-flex h-7 items-center rounded-full bg-primary/10 px-2.5 font-semibold text-primary">
                {t('inbox.bulkSelected', { count: checked.size })}
              </span>
              {canBulkEdit && (
                <SelectMenu
                  size="sm"
                  value=""
                  placeholder={t('inbox.bulkSetStatus')}
                  aria-label={t('inbox.bulkSetStatus')}
                  className="bg-card/80"
                  onChange={(v) => {
                    if (v) void bulkSetStatus(v as ConversationStatus);
                  }}
                  options={STATUSES.map((s) => ({
                    value: s,
                    label: t(`status.${s}`, { ns: 'common' }),
                  }))}
                />
              )}
              {canBulkEdit && (
                <SelectMenu
                  size="sm"
                  value=""
                  placeholder={t('inbox.bulkAddTag')}
                  aria-label={t('inbox.bulkAddTag')}
                  className="bg-card/80"
                  onChange={(v) => {
                    if (v) void bulkAddTag(v);
                  }}
                  options={(tags.data ?? []).map((tg) => ({ value: tg.id, label: tg.name }))}
                />
              )}
              {/*
                DELETE — `delete_chats` (owner, 2026-10-06). It was the
                Administrator's alone (owner, 2026-09-27) and still defaults to
                nobody else; the owner can now hand it out per role. Hiding it
                is only a courtesy — the API refuses a role without
                `conversations.delete` however the button is reached.
              */}
              {canDeleteChats && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 px-3 text-xs text-destructive"
                  onClick={() => setConfirmDelete(true)}
                >
                  {t('inbox.bulkDelete', { defaultValue: 'Delete' })}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="ms-auto h-8 px-3 text-xs"
                onClick={() => setChecked(new Set())}
              >
                {t('inbox.bulkClear')}
              </Button>
            </div>
          )}

          {/* List — no borders between rows; hover bg + active bg do the work.

              `overflow-y-auto overflow-x-hidden`, NOT `overflow-auto`. The
              panel runs about 4px wider than its own box at some widths — a
              ring/shadow artifact, not content — and `overflow-auto` turned
              those 4px into a horizontal scroll that slid the whole list
              sideways to reveal nothing, cutting names off at the start. There
              is nothing to see across; rows truncate rather than extend. */}
          <div className="flex-1 overflow-y-auto overflow-x-hidden">
            {conversations.isError ? (
              <ErrorState
                title={t('inbox.loadError', { defaultValue: 'Could not load chats' })}
                message={t('inbox.loadErrorHint', {
                  defaultValue: 'Check your connection and try again.',
                })}
                retryLabel={t('actions.retry', { ns: 'common', defaultValue: 'Retry' })}
                onRetry={() => void conversations.refetch()}
              />
            ) : conversations.isLoading ? (
              <ul className="pt-1">
                {Array.from({ length: 6 }).map((_, i) => (
                  <li
                    key={i}
                    className="flex min-h-14 w-full items-center gap-3 border-b border-b-foreground/[0.06] px-4 last:border-b-0"
                  >
                    <Skeleton className="h-7 w-7 rounded-full" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-3 w-2/3" />
                      <Skeleton className="h-3.5 w-14 rounded-full" />
                    </div>
                  </li>
                ))}
              </ul>
            ) : conversations.data && conversations.data.length > 0 ? (
              <>
                {/* px-4 puts this checkbox on the same column as the row
                    checkboxes below (ms-4) — one aligned select rail. Only
                    offered when there is a bulk action to apply. */}
                {canSelect && (
                  <label className="flex h-9 items-center gap-2 border-b border-b-foreground/[0.06] px-4 text-xs font-medium text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={allChecked}
                      ref={(el) => {
                        if (el) el.indeterminate = someChecked && !allChecked;
                      }}
                      onChange={toggleAll}
                      className="h-4 w-4 rounded border-border-strong bg-input accent-primary"
                    />
                    {t('inbox.selectAll')}
                  </label>
                )}
                <ul className="space-y-1 px-2 pb-2 pt-1.5">
                  {conversations.data.map((c) => {
                    const active = selected === c.id;
                    const unread = c.unread_count_agent > 0;
                    /* THROUGH `displayContactName`: a stored name that is
                       really a phone or a machine address (`…@yiji.com`) shows
                       as the MOBILE, which is what an agent scans this list
                       for (ops, 2026-10-04). */
                    const displayName =
                      displayContactName(c.contact?.name, c.contact?.phone) ||
                      c.contact?.phone ||
                      c.contact?.email ||
                      t('inbox.unknownContact');
                    const previewText = previewFor(c.id);
                    return (
                      <li
                        key={c.id}
                        // Board table row: full-bleed, hairline bottom rule, a
                        // 2px start accent when active. Side-scoped border
                        // colors (border-b-* / border-s-*) so the two edges
                        // never fight — cn() is a plain joiner, not a merger.
                        className={cn(
                          /* Cards, not ruled rows. Selected = an indigo-tinted
                             card; unread = bold name, darker preview, the dot
                             and the count. No motion on select: an agent does
                             it hundreds of times a day (DESIGN.md). */
                          'group relative flex min-h-14 items-stretch rounded-[1.125rem] transition-colors duration-fast ease-out',
                          active
                            ? 'bg-primary/[0.09] ring-1 ring-inset ring-primary/25'
                            : 'hover:bg-foreground/[0.035]',
                        )}
                      >
                        {canSelect && (
                          <input
                            type="checkbox"
                            className="ms-4 mt-4 h-4 w-4 rounded border-border-strong bg-card accent-primary opacity-0 group-hover:opacity-100 checked:opacity-100 transition-opacity duration-fast"
                            checked={checked.has(c.id)}
                            onChange={() => toggleOne(c.id)}
                            aria-label={displayName}
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => setSelected(c.id)}
                          // The pointer reaches the row a beat before the click
                          // does, and that beat is longer than the commerce
                          // call — so the order panel is already answered by
                          // the time it mounts. Focus too, for the keyboard.
                          onMouseEnter={() => prefetchOrders(c)}
                          onFocus={() => prefetchOrders(c)}
                          className="flex min-w-0 flex-1 items-center gap-3 rounded-[1.125rem] px-3 py-2.5 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                        >
                          {/* Messenger row: hairline-ringed avatar, name + last
                              message line, accent time and an unread bubble. */}
                          <span
                            className={cn(
                              'shrink-0 rounded-full ring-2 ring-offset-1 ring-offset-card',
                              unread ? 'ring-primary/45' : 'ring-transparent',
                            )}
                          >
                            <Avatar
                              name={c.contact?.name}
                              email={c.contact?.email}
                              phone={c.contact?.phone}
                              size="md"
                            />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                <span
                                  className={cn(
                                    'truncate text-sm',
                                    unread
                                      ? 'font-semibold text-foreground'
                                      : 'font-medium text-foreground/90',
                                  )}
                                >
                                  {displayName}
                                </span>
                                {/* Jade unread dot — glows on the dark canvas. */}
                                {unread && (
                                  <span
                                    aria-hidden
                                    className="h-2 w-2 shrink-0 rounded-full bg-primary"
                                  />
                                )}
                              </span>
                              <span
                                className={cn(
                                  'shrink-0 text-2xs tabular-nums',
                                  unread ? 'font-semibold text-primary' : 'text-muted-foreground',
                                )}
                              >
                                {formatRelative(c.last_message_at, undefined, now)}
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center gap-2">
                              <span
                                className={cn(
                                  'min-w-0 flex-1 truncate text-xs',
                                  unread
                                    ? 'font-semibold text-foreground/85'
                                    : 'text-muted-foreground',
                                )}
                              >
                                {previewText}
                              </span>
                              {(c.priority === 'urgent' || c.priority === 'high') && (
                                <Pill tone={c.priority === 'urgent' ? 'pink' : 'orange'} size="sm">
                                  {t(`priority.${c.priority}`, { ns: 'common' })}
                                </Pill>
                              )}
                              {unread && (
                                <span
                                  className="inline-flex h-5 min-w-[20px] shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-2xs font-bold text-primary-foreground tabular-nums"
                                  aria-label={`${c.unread_count_agent} unread`}
                                >
                                  {c.unread_count_agent}
                                </span>
                              )}
                            </div>
                            {c.tags && c.tags.length > 0 && (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {c.tags.map((tg) =>
                                  tg.tags_id ? (
                                    <span
                                      key={tg.tags_id.id}
                                      className="rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground"
                                      style={
                                        tg.tags_id.color
                                          ? {
                                              background: `${tg.tags_id.color}24`,
                                              color: tg.tags_id.color,
                                            }
                                          : undefined
                                      }
                                    >
                                      {tg.tags_id.name}
                                    </span>
                                  ) : null,
                                )}
                              </div>
                            )}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {hasMore && (
                  <div className="flex justify-center px-2 pb-4">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={conversations.isFetching}
                      onClick={() => setPage((n) => n + INBOX_PAGE_SIZE)}
                    >
                      {conversations.isFetching
                        ? t('inbox.loadingMore', { defaultValue: 'Loading…' })
                        : t('inbox.loadMore', {
                            defaultValue: 'Load more ({{shown}} of {{total}})',
                            shown: loaded,
                            total: total.data ?? loaded,
                          })}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-col items-center gap-4 p-6 pt-12 text-center">
                <InboxEmptyArt size={160} />
                <div className="space-y-1">
                  <h3 className="text-md font-semibold text-foreground">
                    {anyFilterOn
                      ? t('inbox.emptyFiltered', {
                          defaultValue: 'Nothing matches these filters.',
                        })
                      : t('inbox.empty')}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {anyFilterOn
                      ? t('inbox.emptyFilteredHint', {
                          defaultValue:
                            'Chats are hidden, not gone. Clear the filters to see them.',
                        })
                      : t('inbox.emptyHint', {
                          defaultValue: 'New chats from your widget land here in real time.',
                        })}
                  </p>
                </div>
                {anyFilterOn && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      setFilters((f) => ({
                        ...f,
                        status: 'all',
                        priority: 'all',
                        vendor: undefined,
                        /* NOT assignment: clearing filters must not hand
                           somebody the whole inbox. The queue is not a filter. */
                        query: '',
                      }))
                    }
                  >
                    {t('inbox.clearFilters', { defaultValue: 'Clear filters' })}
                  </Button>
                )}
              </div>
            )}
          </div>
          {isDesktop && (
            <ResizeHandle
              bind={list.bind}
              dragging={list.dragging}
              side="start"
              label={t('inbox.resizeList', { defaultValue: 'Resize chat list' })}
            />
          )}
        </aside>
      )}

      {showConversation && (
        <section className="flex-1 min-w-0 overflow-hidden">
          {selected ? (
            <ConversationView conversationId={selected} onBack={() => setSelected(null)} />
          ) : (
            (() => {
              const all = conversations.data ?? [];
              // Same inbox-wide counts as the rail: the welcome pane greets the
              // agent with the state of their inbox, not of whatever filter
              // happens to be on.
              const openCount = counts.data?.open ?? 0;
              const urgentCount = counts.data?.urgent ?? 0;
              const unreadCount = counts.data?.unread ?? 0;
              const waiting = [...all]
                .filter((c) => c.status === 'open')
                .sort((a, b) => (a.last_message_at ?? '').localeCompare(b.last_message_at ?? ''))
                .slice(0, 5);
              return (
                /*
                 * CENTRED BY AUTO MARGINS, NOT `justify-center`.
                 *
                 * This was `h-full … justify-center` with no overflow, so on a
                 * short laptop the content was taller than the pane and got
                 * SLICED at both ends — the hero's heading cut through the
                 * middle, which reads as the stat cards overlapping it. Nothing
                 * was ever stacked; it was being clipped.
                 *
                 * `justify-center` on a scrollable container is the trap: it
                 * pushes overflow past the top edge where no scroll can reach
                 * it. Auto margins on the first and last child centre the block
                 * when there IS room and collapse to nothing when there is not,
                 * so the content simply scrolls. `min-h-full` rather than
                 * `h-full` lets it grow past the pane instead of being trapped
                 * inside it.
                 */
                <div className="h-full overflow-y-auto">
                  <div className="mx-auto flex min-h-full max-w-3xl flex-col gap-5 p-6 [&>*:first-child]:mt-auto [&>*:last-child]:mb-auto">
                    {/* The agent's morning glance, on the admin Dashboard's HERO
                      surface (deep indigo, Dash.tsx) - the same welcome language
                      in both portals. White ink: the fill is dark in both themes. */}
                    <div className="relative overflow-hidden rounded-[1.625rem] bg-[radial-gradient(90%_80%_at_100%_0%,oklch(0.477_0.223_278/0.55),transparent_60%),linear-gradient(160deg,oklch(0.25_0.04_278),oklch(0.19_0.03_278))] p-7 shadow-float motion-safe:animate-rise-in">
                      <div
                        aria-hidden
                        className="absolute -bottom-24 -end-16 h-64 w-64 rounded-full border-[28px] border-white/[0.04]"
                      />
                      <h2 className="relative font-display text-[1.875rem] font-semibold leading-[1.2] tracking-[-0.025em] text-balance text-white">
                        {openCount === 0
                          ? `${t('inbox.welcome.zeroTitle')} ${t('inbox.welcome.zeroAccent')}`
                          : `${t('inbox.welcome.waiting', { count: openCount })} ${
                              urgentCount > 0
                                ? t('inbox.welcome.urgentAccent', { count: urgentCount })
                                : t('inbox.welcome.pace')
                            }`}
                      </h2>
                      <p className="relative mt-2.5 max-w-prose text-sm text-white/80">
                        {t('inbox.welcomeHint', {
                          defaultValue:
                            'Pick the next thread on the left, or filter by what needs attention first.',
                        })}
                      </p>
                    </div>

                    {/* Board KPI tiles — the shared StatCard anatomy: hero numeral,
                      tinted icon chip, uppercase micro-label. Urgent is magenta
                      to match the list strip's urgent numeral (one number, one
                      hue everywhere); unread is jade to match the list's unread
                      dot. Colour stays an accent, never a surface fill. */}
                    <div className="grid grid-cols-3 gap-3" data-inbox-stats="">
                      <StatCard
                        label={t('inbox.stats.open', { defaultValue: 'open' })}
                        value={openCount}
                        tone="success"
                        icon={
                          <svg
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="h-4 w-4"
                            aria-hidden
                          >
                            <path d="M13.5 7.5a5.5 5.5 0 0 1-8.03 4.9L2.5 13.5l1.03-3A5.5 5.5 0 1 1 13.5 7.5Z" />
                          </svg>
                        }
                      />
                      <StatCard
                        label={t('inbox.stats.urgent', { defaultValue: 'urgent' })}
                        value={urgentCount}
                        tone="pink"
                        icon={
                          <svg
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="h-4 w-4"
                            aria-hidden
                          >
                            <path d="M8.9 1.8 3.8 9h3.1l-.8 5.2L11.2 7H8.1l.8-5.2Z" />
                          </svg>
                        }
                      />
                      <StatCard
                        label={t('inbox.stats.unread', { defaultValue: 'unread' })}
                        value={unreadCount}
                        tone="primary"
                        icon={
                          <svg
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="h-4 w-4"
                            aria-hidden
                          >
                            <path d="M12.6 11.2H3.4c.9-1 1.35-2.5 1.35-4.45a3.25 3.25 0 0 1 6.5 0c0 1.95.45 3.45 1.35 4.45Z" />
                            <path d="M6.7 13.2a1.45 1.45 0 0 0 2.6 0" />
                          </svg>
                        }
                      />
                    </div>

                    {/* Oldest-waiting, not most-recent: the rail beside this is
                      already sorted newest-first, so repeating it here was a
                      mirror. What an agent cannot see there is who has been
                      waiting longest, which is where to start. */}
                    {waiting.length > 0 ? (
                      <SectionCard
                        title={t('inbox.welcome.waitingLongest', {
                          defaultValue: 'Waiting longest',
                        })}
                      >
                        <ul className="divide-y divide-foreground/[0.06]">
                          {waiting.map((c) => {
                            // Same rule as the inbox list: a phone-shaped
                            // name reads as the canonical 05 number.
                            const name =
                              displayContactName(c.contact?.name, c.contact?.phone) ||
                              c.contact?.phone ||
                              c.contact?.email ||
                              t('inbox.unknownContact');
                            // Same last-message line as the inbox list — without
                            // it each row is a name and a void of unused width.
                            const preview = previewFor(c.id);
                            return (
                              <li key={c.id}>
                                <button
                                  type="button"
                                  onClick={() => setSelected(c.id)}
                                  className="group flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-start transition-colors duration-fast ease-out hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                >
                                  <Avatar
                                    name={c.contact?.name}
                                    email={c.contact?.email}
                                    phone={c.contact?.phone}
                                    size="md"
                                  />
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-sm font-semibold text-foreground">
                                      {name}
                                    </span>
                                    {preview && (
                                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                                        {preview}
                                      </span>
                                    )}
                                  </span>
                                  <Pill
                                    tone={STATUS_TONE[normaliseConversationStatus(c.status)]}
                                    size="sm"
                                  >
                                    {t(`status.${c.status}`, { ns: 'common' })}
                                  </Pill>
                                  <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                                    {formatRelative(c.last_message_at, undefined, now)}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </SectionCard>
                    ) : (
                      <div className="flex items-center gap-4 rounded-2xl bg-card p-6 shadow-soft ring-1 ring-foreground/[0.06]">
                        <ConversationPlaceholderArt size={96} />
                        <p className="max-w-xs text-sm text-muted-foreground">
                          {t('inbox.welcome.zeroArt')}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              );
            })()
          )}
        </section>
      )}

      {/*
        DELETING A CHAT IS IRREVERSIBLE, and it takes the thread with it —
        `messages`, their files and the tag links all cascade. So the dialog
        says the count and says what goes, rather than asking "are you sure".
      */}
      <ConfirmDialog
        open={confirmDelete}
        destructive
        title={t('inbox.bulkDeleteTitle', {
          count: checked.size,
          defaultValue: 'Delete {{count}} chats?',
        })}
        description={t('inbox.bulkDeleteBody', {
          defaultValue:
            'This cannot be undone. Every message in them is deleted too. Tickets raised from these chats are kept.',
        })}
        confirmLabel={t('inbox.bulkDelete', { defaultValue: 'Delete' })}
        cancelLabel={t('actions.cancel', { ns: 'common', defaultValue: 'Cancel' })}
        loading={removeConversation.isPending}
        onConfirm={() => void bulkDelete()}
        onCancel={() => setConfirmDelete(false)}
      />

      {/*
        START A CHAT (EMA-10). Lands the agent in the new thread on the SAME
        page — the spec is explicit that there is no navigation away, and the
        inbox already renders the selected conversation beside the list.
      */}
      <StartChatDialog
        open={composing}
        onClose={() => setComposing(false)}
        onStarted={(conversationId) => {
          setSelected(conversationId);
          /* The chat is brand new, so the list query has never seen it. Without
             this the thread opens beside a list that does not contain it, and
             the agent's own new chat looks like it did not happen. */
          void qc.invalidateQueries({ queryKey: ['conversations'] });
        }}
      />
    </div>
  );
}
