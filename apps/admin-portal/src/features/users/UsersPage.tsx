import { useState } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useTranslation } from 'react-i18next';
import {
  Avatar,
  Button,
  cn,
  ConfirmDialog,
  Drawer,
  DrawerSection,
  EmptyState,
  ErrorState,
  FormField,
  Input,
  Pill,
  ProgressRing,
  SearchIcon,
  SelectMenu,
  ShieldIcon,
  Skeleton,
  StatCard,
  toast,
  Pagination,
  UsersIcon,
  ZapIcon,
} from '@yiji/ui';
import {
  useUsers,
  useRoles,
  useCreateUser,
  useUpdateUser,
  useDeleteUser,
  useMyUserAdminBlock,
  type AdminUser,
} from './api.js';
import { useTeams } from '../teams/api.js';
import {
  isUserAdminBlocked,
  loginIdentity,
  loginNameFromIdentity,
  normalizeLoginName,
  staffFullName,
  tenantTimeZone,
  zonedDay,
  zonedIso,
} from '@yiji/shared-types';

/** The last moment of a calendar day in the client's zone (ours: Riyadh), as an ISO instant. */
const endOfRiyadhDay = (yyyyMmDd: string): string =>
  new Date(zonedIso(yyyyMmDd, '23:59:59', tenantTimeZone())).toISOString();
/** An ISO instant as the client's calendar day it falls on (ours: Riyadh). */
const riyadhDay = (iso: string): string => zonedDay(iso, tenantTimeZone());
import { useAuth } from '../../lib/auth/AuthContext.js';
import { PAGE_BODY, PageHeader } from '../../components/shell/Page.js';
import { SearchField } from '../../components/SearchField.js';

const schema = z.object({
  /**
   * The employee id. This is what staff type to sign in, and the Directus
   * identity is derived from it — see `loginIdentity`.
   *
   * Letters, digits, dots, dashes and underscores only: it becomes the local
   * part of an address, and a space or an `@` in there produces an identity
   * nobody can authenticate as.
   */
  /*
   * OPTIONAL, and `@` IS ALLOWED.
   *
   * Two changes the owner asked for (2026-09-15):
   *
   *  - `@` was rejected, so an account whose sign-in name IS an address
   *    (e.habibi@anan.sa) could not be saved. `loginIdentity` has always
   *    passed anything containing `@` straight through as a real address, so
   *    the form was refusing something the rest of the stack already handled.
   *
   *  - Empty is now legal: a person with no employee id signs in with their
   *    email instead. The submit path falls back to `contact_email`, so the
   *    rule is simply "login name if there is one, otherwise the email".
   */
  login_name: z
    .string()
    .regex(/^[A-Za-z0-9._@-]*$/, 'Letters, numbers, dot, dash, underscore and @ only.')
    .optional()
    .or(z.literal('')),
  /**
   * A real address for contacting them. OPTIONAL, and never the sign-in
   * identity: most staff have no work address, and requiring one only meant
   * inventing them.
   */
  contact_email: z.string().email().optional().or(z.literal('')),
  // Optional so editing doesn't force a password reset; required-on-create is
  // enforced in onSubmit.
  password: z.string().min(6).optional().or(z.literal('')),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  role: z.string().min(1),
  team: z.string().optional(),
  status: z.enum(['active', 'inactive']).optional(),
  locale: z.enum(['en', 'ar']).optional(),
  /** YYYY-MM-DD, or '' for no block. The Administrator's field only. */
  user_admin_blocked_until: z.string().optional(),
});
type FormValues = z.infer<typeof schema>;

const PAGE_SIZE = 20;

export function UsersPage() {
  const { t } = useTranslation();
  const { user: currentUser, can, isOwner: viewerIsAdministrator } = useAuth();
  /* The Administrator's per-person block on the SIGNED-IN user (owner, 26 Nov
     2026). The server refuses anyway; this stops offering what it would refuse. */
  const myBlock = useMyUserAdminBlock();
  const iAmBlocked = isUserAdminBlocked(myBlock.data);
  const users = useUsers();
  const roles = useRoles();
  const teams = useTeams();
  const createUser = useCreateUser();
  const updateUser = useUpdateUser();
  const deleteUser = useDeleteUser();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [search, setSearch] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const {
    register,
    handleSubmit,
    reset,
    control,
    formState: { errors, isSubmitting, dirtyFields },
  } = useForm<FormValues>({ resolver: zodResolver(schema) });

  const openCreate = () => {
    setEditing(null);
    // Pre-select Agent — the overwhelmingly common case — so creating a teammate
    // is one click. The field stays visible + changeable. Falls back to empty if
    // no Agent role exists (forcing an explicit pick).
    const agentRole = (roles.data ?? []).find((r) => r.name.toLowerCase() === 'agent');
    reset({
      login_name: '',
      contact_email: '',
      password: '',
      first_name: '',
      last_name: '',
      role: agentRole?.id ?? '',
      team: '',
      locale: 'en',
    });
    setOpen(true);
  };
  const openEdit = (u: AdminUser) => {
    setEditing(u);
    reset({
      // Existing accounts may carry a real address as their identity — those
      // predate employee-id login and keep it. `loginNameFromIdentity` returns
      // null for one, so the field shows what they actually sign in with.
      login_name: u.login_name ?? loginNameFromIdentity(u.email) ?? u.email ?? '',
      contact_email: u.contact_email ?? '',
      password: '',
      first_name: u.first_name ?? '',
      last_name: u.last_name ?? '',
      role: u.role?.id ?? '',
      team: u.team?.id ?? '',
      status: (u.status as 'active' | 'inactive') ?? 'active',
      user_admin_blocked_until: u.user_admin_blocked_until
        ? riyadhDay(u.user_admin_blocked_until)
        : '',
    });
    setOpen(true);
  };

  // Guard against locking yourself out / removing the project owner.
  const isSelf = editing?.id === currentUser?.id;
  const isOwner = editing?.role?.name?.toLowerCase() === 'administrator';
  /*
   * DELETING A PERSON IS AN ADMIN ACT.
   *
   * This checked only that you were not deleting yourself or the project
   * owner — so any role that could reach this page could remove accounts
   * (owner, 2026-09-15). Deletion is irreversible and takes the person's
   * history with it, so it is its own privilege, `delete_users` (owner,
   * 2026-10-06), whose default is the two roles that own the user list:
   * WeCare Admin and Administrator.
   *
   * Hiding the button is not the security boundary — Directus is — but a
   * control nobody should press should not be on screen either.
   */
  const viewerMayDelete = can('delete_users');
  const canDelete = !!editing && !isSelf && !isOwner && viewerMayDelete;

  // Administrator is the system superuser (full schema + permission control) and
  // must NOT be assignable from the portal — granting it is a privilege-escalation
  // risk. We drop it from the selectable roles, keeping it only when editing
  // someone who is ALREADY an Administrator, so their role still displays and is
  // never silently downgraded on save.
  const roleOptions = (roles.data ?? [])
    .filter((r) => r.name.toLowerCase() !== 'administrator' || isOwner)
    .map((r) => ({ value: r.id, label: r.name }));
  /*
   * A user whose role the viewer may not assign (owner, 18 Nov 2026: a WeCare
   * Supervisor assigns WeCare Agent and WeCare Supervisor only): their role is
   * still SHOWN, never silently swapped for one in the list. Saving such a
   * user is refused by the database, which is the real boundary.
   */
  if (editing?.role?.id && !roleOptions.some((o) => o.value === editing.role!.id)) {
    roleOptions.push({ value: editing.role.id, label: editing.role.name ?? '—' });
  }

  const onSubmit = handleSubmit(async (values) => {
    /*
     * LOGIN NAME IF THERE IS ONE, OTHERWISE THE EMAIL (owner, 2026-09-15).
     *
     * Staff who have an employee id sign in with it; people who do not — an
     * administrator, a manager with a real work address — sign in with their
     * email instead. `loginIdentity` already handles both shapes: it passes
     * anything containing `@` through untouched and mints
     * `<id>@staff.example.com` for a bare employee id. The only thing missing
     * was allowing the field to be blank and falling through to the address.
     */
    const signInName = (values.login_name ?? '').trim();
    const signInIdentity = loginIdentity(signInName || (values.contact_email ?? '').trim());
    try {
      if (editing) {
        const patch: Record<string, unknown> = {
          login_name: signInName ? normalizeLoginName(signInName) : null,
          contact_email: values.contact_email || null,
          // The identity follows the login name WHENEVER IT CHANGES.
          //
          // The first version of this left a real-email account's identity
          // alone, which meant an admin could type a new employee id, press
          // Save, see it stored — and the person would still have to sign in
          // with the old address. A field that accepts a value and then does
          // not honour it is worse than one that refuses it.
          //
          // Untouched login name, untouched identity: nobody's sign-in changes
          // as a side effect of editing their team.
          ...(dirtyFields.login_name && signInIdentity ? { email: signInIdentity } : {}),
          first_name: values.first_name || null,
          last_name: values.last_name || null,
          role: values.role,
          team: values.team || null,
          status: values.status ?? 'active',
        };
        // Dirty, not merely non-empty: a value this form never asked for
        // must not be able to change somebody's password. Belt and braces
        // with the autocomplete above — either alone would have prevented it.
        if (values.password && dirtyFields.password) patch.password = values.password;
        /* The per-person block: the Administrator's alone, sent only when
           changed (the server strips it from anyone else's save anyway). */
        if (viewerIsAdministrator && dirtyFields.user_admin_blocked_until) {
          const day = (values.user_admin_blocked_until ?? '').trim();
          patch.user_admin_blocked_until = day ? endOfRiyadhDay(day) : null;
        }
        await updateUser.mutateAsync({ id: editing.id, patch });
        toast.success(t('users.updated', { defaultValue: 'User updated.' }));
      } else {
        if (!values.password) {
          toast.error(t('users.passwordRequired', { defaultValue: 'Password is required.' }));
          return;
        }
        await createUser.mutateAsync({
          // Minted, never typed: nobody has to invent an address for a person
          // who does not have one.
          email: signInIdentity ?? '',
          /*
           * NULL when there is no employee id, never `''`.
           *
           * `login_name` is UNIQUE, and an empty string is a VALUE: the first
           * person saved without an employee id took the one `''` slot, and
           * every one after them was refused with "could not be saved" — a
           * message that pointed at nothing the administrator had typed. NULL
           * is exempt from a unique constraint, so any number of people may
           * sign in with their email instead (owner, 2026-09-24).
           */
          login_name: signInName ? normalizeLoginName(signInName) : null,
          contact_email: values.contact_email || null,
          password: values.password,
          first_name: values.first_name,
          last_name: values.last_name,
          role: values.role,
          team: values.team || null,
          locale: values.locale,
        });
        toast.success(t('users.created'));
      }
      reset();
      setOpen(false);
      setEditing(null);
    } catch {
      toast.error(
        editing
          ? t('users.saveError', { defaultValue: 'Could not save.' })
          : t('users.createError'),
      );
    }
  });

  const onDelete = async () => {
    if (!editing || !canDelete) return;
    try {
      await deleteUser.mutateAsync(editing.id);
      toast.success(t('users.deleted', { defaultValue: 'User deleted.' }));
      setConfirmDelete(false);
      setOpen(false);
      setEditing(null);
    } catch {
      toast.error(t('users.deleteError', { defaultValue: 'Could not delete user.' }));
    }
  };

  const filtered = (users.data ?? []).filter((u) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    const full = staffFullName(u, '').toLowerCase();
    return (
      (u.email ?? '').toLowerCase().includes(q) ||
      // The employee id is what a supervisor is holding when they come looking
      // for somebody — more often than a name, and always more exactly.
      (u.login_name ?? '').toLowerCase().includes(q) ||
      (u.contact_email ?? '').toLowerCase().includes(q) ||
      full.includes(q) ||
      (u.role?.name ?? '').toLowerCase().includes(q) ||
      (u.team?.name ?? '').toLowerCase().includes(q)
    );
  });

  /* Long lists page rather than scroll — the same control the ticket report
     uses, so every table in the product behaves the same way. */
  const [page, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pageCount);
  const paged = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  const list = users.data ?? [];
  const total = list.length;
  const activeCount = list.filter((u) => u.status === 'active').length;
  const adminCount = list.filter((u) => u.role?.name?.toLowerCase() === 'administrator').length;
  const teamlessCount = list.filter((u) => !u.team).length;
  const activePct = total > 0 ? Math.round((activeCount / total) * 100) : 0;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* The Rapport header: the big title, what the page is for under it,
          search and Create on the far side. The "14 total · 14 active" strip
          that sat beside the title is gone - the tiles below say it. */}
      <PageHeader
        title={t('users.title')}
        description={t('users.heroSubtitle', {
          defaultValue:
            'Everyone who can sign in to the CRM — their role, team, and account status at a glance. Select anyone to edit access or reset a password.',
        })}
        actions={
          <>
            <SearchField
              className="w-full sm:w-56"
              aria-label={t('users.searchPlaceholder', { defaultValue: 'Search…' })}
              placeholder={t('users.searchPlaceholder', {
                defaultValue: 'Search…',
              })}
              value={search}
              onValueChange={setSearch}
            />
            <Button
              type="button"
              size="sm"
              onClick={openCreate}
              iconStart={<PlusIcon />}
              disabled={iAmBlocked}
            >
              {t('users.create')}
            </Button>
          </>
        }
      />

      <div className={PAGE_BODY}>
        {iAmBlocked && myBlock.data && (
          <p
            role="status"
            className="mb-4 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            {t('users.blockedNotice', {
              defaultValue:
                'You cannot create or change users until {{date}}. The Administrator has blocked it.',
              date: riyadhDay(myBlock.data),
            })}
          </p>
        )}
        {!users.isLoading && !users.isError && list.length > 0 && (
          <div className="mb-4">
            {/* Boxed board tiles — tinted icon chips, hero numerals; tone lives
                in the chip / dot, never in a colored outline. */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <StatCard
                icon={<UsersIcon />}
                tone="primary"
                label={t('users.total', { defaultValue: 'total' })}
                value={total}
              />
              <StatCard
                icon={<ZapIcon />}
                tone="success"
                label={t('users.active', { defaultValue: 'active' })}
                value={activeCount}
                visual={
                  <span className="hidden sm:block">
                    <ProgressRing
                      value={activePct}
                      tone="success"
                      size={40}
                      label={`${activePct}%`}
                    />
                  </span>
                }
              />
              <StatCard
                icon={<ShieldIcon />}
                tone="pink"
                label={t('users.admins', { defaultValue: 'admins' })}
                value={adminCount}
              />
              {/* No icon here on purpose: the warning hue may not tint a chip
                  (light-token contrast), so the label dot carries it. */}
              <StatCard
                tone={teamlessCount > 0 ? 'warning' : 'default'}
                label={t('users.noTeamShort', { defaultValue: 'no team' })}
                value={teamlessCount}
              />
            </div>
          </div>
        )}
        {users.isError ? (
          <ErrorState
            title={t('users.loadError', { defaultValue: 'Could not load users' })}
            message={t('users.loadErrorHint', {
              defaultValue: 'Check your connection and try again.',
            })}
            retryLabel={t('actions.retry', { ns: 'common', defaultValue: 'Retry' })}
            onRetry={() => void users.refetch()}
          />
        ) : users.isLoading ? (
          <div className="divide-y divide-foreground/[0.06] rounded-2xl bg-card ring-1 ring-foreground/[0.06] shadow-soft">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex min-h-14 items-center gap-3 px-4 py-3">
                <Skeleton className="h-8 w-8 rounded-full" />
                <Skeleton className="h-3 w-1/3" />
                <Skeleton className="ms-auto h-3 w-16" />
              </div>
            ))}
          </div>
        ) : !users.data || users.data.length === 0 ? (
          <EmptyState
            title={t('users.empty')}
            description={t('users.emptyHint', {
              defaultValue: 'Invite your first teammate by clicking Create user.',
            })}
            action={
              <Button
                type="button"
                onClick={openCreate}
                iconStart={<PlusIcon />}
                disabled={iAmBlocked}
              >
                {t('users.create')}
              </Button>
            }
          />
        ) : filtered.length === 0 ? (
          /* Composed miss state — an icon chip and a real title, never a bare
             text line floating in dead space. */
          <EmptyState
            icon={<SearchIcon size={20} />}
            title={t('users.noMatch', {
              defaultValue: 'No accounts match your search.',
            })}
          />
        ) : (
          /* Dense list — one row per account (density is a feature). Rows sit
             flush inside one board card: hairline separators, quiet hover,
             a footer aggregate band. Columns read like a table at sm+. */
          <div className="overflow-hidden rounded-2xl bg-card ring-1 ring-foreground/[0.06] shadow-soft">
            {/* Micro-label column header band — anchors the pill columns so
                they read as a table, not floating chips. Reuses the same
                gap + fixed widths as the rows below. */}
            {/* The table language every list in the console shares (owner,
                2026-10-22): a quiet sentence-case header row, 28px insets at
                both ends, and start-aligned columns with room to read. */}
            <div className="hidden h-12 items-center gap-5 border-b border-foreground/[0.065] px-7 text-[0.78125rem] font-semibold tracking-[0.01em] text-muted-foreground sm:flex">
              <span className="flex-1">{t('users.title')}</span>
              <span className="w-40 shrink-0">{t('users.role')}</span>
              <span className="w-44 shrink-0">{t('users.team')}</span>
            </div>
            <ul className="divide-y divide-foreground/[0.06]">
              {paged.map((u) => {
                const fullName = staffFullName(u, '');
                const identifier = u.login_name ?? loginNameFromIdentity(u.email) ?? u.email;
                const isAdmin = u.role?.name?.toLowerCase() === 'administrator';
                return (
                  <li key={u.id}>
                    <button
                      type="button"
                      onClick={() => openEdit(u)}
                      className={cn(
                        'group flex min-h-[3.75rem] w-full items-center gap-3 px-4 py-3 text-start sm:gap-5 sm:px-7',
                        'transition-colors duration-fast ease-out hover:bg-foreground/[0.03]',
                        'focus-visible:outline-none focus-visible:bg-foreground/[0.05]',
                      )}
                    >
                      {/* No presence dot — a green avatar dot reads as "online",
                          which we don't track. Account status shows as a label. */}
                      <Avatar name={fullName} email={u.email} size="md" className="shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold text-foreground">
                            {fullName || identifier}
                          </span>
                          {u.status !== 'active' && (
                            <Pill tone="muted" size="sm" dot className="shrink-0">
                              {t('users.inactive', { defaultValue: 'Inactive' })}
                            </Pill>
                          )}
                        </div>
                        {/* The employee id, not the minted address: `4417` is
                            what this person types and what a colleague would
                            quote back.
                            
                            Suppressed when it is ALREADY the line above. A user
                            with no name falls back to their employee id for the
                            title, and printing it again underneath rendered the
                            same string twice. */}
                        {identifier && identifier !== fullName && (
                          <div className="truncate text-xs text-muted-foreground">{identifier}</div>
                        )}
                      </div>
                      {/* Fixed-width column so pills line up under the ROLE
                          header instead of ragging to their own widths. */}
                      <span className="hidden w-40 shrink-0 sm:flex">
                        <span
                          className={cn(
                            'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold',
                            isAdmin
                              ? 'bg-primary text-primary-foreground'
                              : 'bg-primary-tint text-primary',
                          )}
                        >
                          {u.role?.name ?? '—'}
                        </span>
                      </span>
                      {u.team ? (
                        <span
                          title={u.team.name}
                          className="hidden w-44 shrink-0 truncate text-sm text-muted-foreground sm:block"
                        >
                          {u.team.name}
                        </span>
                      ) : (
                        /* Bare warning ink vanished on the dark canvas — the
                           tinted pill keeps "No team" readable on both themes. */
                        <span title={t('users.noTeam')} className="hidden w-44 shrink-0 sm:flex">
                          <Pill tone="warning" size="sm">
                            {t('users.noTeam')}
                          </Pill>
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
            {/* One footer, inside the card: the count as quiet meta, the pager
                at the end. */}
            <div className="flex min-h-[3.75rem] flex-wrap items-center gap-x-6 gap-y-2 border-t border-foreground/[0.065] px-4 py-2.5 text-[0.78125rem] text-muted-foreground sm:px-7">
              <span className="flex items-baseline gap-1.5">
                <span className="font-semibold tabular-nums text-foreground">
                  {filtered.length}
                </span>
                <span>{t('users.statTotalCap', { defaultValue: 'total' })}</span>
              </span>
              {pageCount > 1 && (
                <div className="ms-auto">
                  <Pagination
                    page={current}
                    pageCount={pageCount}
                    onPage={setPage}
                    prevLabel={t('pagination.prev', { defaultValue: 'Previous' })}
                    nextLabel={t('pagination.next', { defaultValue: 'Next' })}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <Drawer
        open={open}
        onClose={() => {
          setOpen(false);
          setEditing(null);
        }}
        title={editing ? t('users.edit', { defaultValue: 'Edit user' }) : t('users.create')}
        description={
          editing
            ? t('users.editHint', {
                defaultValue: 'Update role, team, status, or reset the password.',
              })
            : t('users.createHint', {
                defaultValue: 'New teammates get an invite email and can sign in immediately.',
              })
        }
        footer={
          <>
            {/* Delete sits on the SAME ROW as Cancel and Save (owner,
                2026-09-15), pushed to the opposite end by `me-auto` so a
                destructive action is never adjacent to the one people reach
                for by habit. `w-full` on the wrapper keeps all three in one
                line rather than letting Delete wrap above them. */}
            {canDelete && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => setConfirmDelete(true)}
                className="me-auto text-destructive hover:bg-destructive/10"
              >
                {t('actions.delete', { ns: 'common', defaultValue: 'Delete' })}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setOpen(false);
                setEditing(null);
              }}
            >
              {t('actions.cancel', { ns: 'common' })}
            </Button>
            <Button
              type="submit"
              form="create-user-form"
              loading={isSubmitting}
              disabled={iAmBlocked && !isSelf}
            >
              {editing
                ? t('actions.save', { ns: 'common', defaultValue: 'Save' })
                : t('users.create')}
            </Button>
          </>
        }
      >
        <form id="create-user-form" onSubmit={onSubmit} className="space-y-5" noValidate>
          <DrawerSection
            title={t('users.sectionIdentity', { defaultValue: 'Identity' })}
            description={t('users.sectionIdentityHint', {
              defaultValue: 'Who they are. Name is optional; email is the unique handle.',
            })}
          >
            <FormField
              label={t('users.loginName', { defaultValue: 'Login name (employee ID)' })}
              hint={t('users.loginNameHint', {
                defaultValue: 'What this person types to sign in. No email needed.',
              })}
              error={errors.login_name?.message}
            >
              <Input
                // Paired with the password field below: left to autofill, the
                // browser treats the two as a sign-in form and fills both.
                autoComplete="off"
                invalid={!!errors.login_name}
                {...register('login_name')}
              />
            </FormField>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField
                label={t('users.firstName')}
                hint={t('users.firstNameHint', {
                  defaultValue: 'Shown in the portal after they sign in.',
                })}
              >
                <Input {...register('first_name')} />
              </FormField>
              <FormField
                label={t('users.lastNameOptional', { defaultValue: 'Last name (optional)' })}
              >
                <Input {...register('last_name')} />
              </FormField>
            </div>
            <FormField
              label={t('users.contactEmail', { defaultValue: 'Email (optional)' })}
              hint={t('users.contactEmailHint', {
                defaultValue: 'For contacting them. Not used to sign in.',
              })}
              error={errors.contact_email?.message}
            >
              <Input
                type="email"
                autoComplete="off"
                invalid={!!errors.contact_email}
                {...register('contact_email')}
              />
            </FormField>
          </DrawerSection>

          <DrawerSection
            title={t('users.sectionAccess', { defaultValue: 'Access' })}
            description={t('users.sectionAccessHint', {
              defaultValue:
                'Role decides what they can do. Team decides where conversations route.',
            })}
          >
            <FormField
              label={t('users.role')}
              error={errors.role?.message}
              hint={t('users.roleHint', {
                defaultValue:
                  'Admin can open this admin portal and manage settings, users, and every conversation. Agent handles only their own assigned queue in the agent portal.',
              })}
            >
              <Controller
                control={control}
                name="role"
                defaultValue=""
                render={({ field }) => (
                  <SelectMenu
                    fullWidth
                    value={field.value ?? ''}
                    onChange={field.onChange}
                    invalid={!!errors.role}
                    aria-label={t('users.role')}
                    placeholder="—"
                    options={roleOptions}
                  />
                )}
              />
            </FormField>
            <FormField label={t('users.team')}>
              <Controller
                control={control}
                name="team"
                defaultValue=""
                render={({ field }) => (
                  <SelectMenu
                    fullWidth
                    value={field.value ?? ''}
                    onChange={field.onChange}
                    aria-label={t('users.team')}
                    options={[
                      { value: '', label: t('users.noTeam') },
                      ...(teams.data ?? []).map((tm) => ({ value: tm.id, label: tm.name })),
                    ]}
                  />
                )}
              />
            </FormField>
            {editing && (
              <FormField
                label={t('users.status', { defaultValue: 'Status' })}
                hint={t('users.statusHint', {
                  defaultValue: 'Inactive accounts cannot sign in but keep their data.',
                })}
              >
                <Controller
                  control={control}
                  name="status"
                  defaultValue="active"
                  render={({ field }) => (
                    <SelectMenu
                      fullWidth
                      value={field.value ?? 'active'}
                      onChange={field.onChange}
                      aria-label={t('users.status', { defaultValue: 'Status' })}
                      options={[
                        { value: 'active', label: t('users.active', { defaultValue: 'Active' }) },
                        {
                          value: 'inactive',
                          label: t('users.inactive', { defaultValue: 'Inactive' }),
                        },
                      ]}
                    />
                  )}
                />
              </FormField>
            )}
            {/* The Administrator's per-person block (owner, 26 Nov 2026): stops
                ONE person managing users until a date, without touching the
                role they share with colleagues. Never shown for the owner. */}
            {editing && viewerIsAdministrator && !isOwner && (
              <FormField
                label={t('users.blockUntil', {
                  defaultValue: 'Blocked from managing users until',
                })}
                hint={t('users.blockUntilHint', {
                  defaultValue:
                    'Until the end of this day (Riyadh time) they cannot create, edit or delete users. Leave empty for no block.',
                })}
              >
                <Input type="date" {...register('user_admin_blocked_until')} />
              </FormField>
            )}
          </DrawerSection>

          <DrawerSection
            title={t('users.sectionCredentials', { defaultValue: 'Credentials & locale' })}
            description={t('users.sectionCredentialsHint', {
              defaultValue: 'Set an initial password and their default UI language.',
            })}
          >
            <FormField
              label={t('auth.password', { ns: 'common' })}
              error={errors.password?.message}
              hint={
                editing
                  ? t('users.passwordEditHint', {
                      defaultValue: 'Leave blank to keep the current password.',
                    })
                  : t('users.passwordHint', { defaultValue: 'At least 6 characters.' })
              }
            >
              <Input
                type="password"
                /*
                 * `new-password`, as every other password field in this app
                 * already does — and this one was the exception.
                 *
                 * This is the agent-login drift. An admin opens a user here to
                 * change a team or a name; the browser sees a password box in a
                 * form beside an email box on a host it has a saved credential
                 * for, and fills BOTH. The admin never sees it, saves the team
                 * change, and the account they edited quietly takes on someone
                 * else's password. The audit trail recorded it perfectly the
                 * whole time — the update rows carry a password key and
                 * origin=:8092 — but nobody read them, so it looked like the
                 * password was rotting on its own.
                 */
                autoComplete="new-password"
                invalid={!!errors.password}
                {...register('password')}
              />
            </FormField>
            {!editing && (
              <FormField label={t('users.locale')}>
                <Controller
                  control={control}
                  name="locale"
                  defaultValue="en"
                  render={({ field }) => (
                    <SelectMenu
                      fullWidth
                      value={field.value ?? 'en'}
                      onChange={field.onChange}
                      aria-label={t('users.locale')}
                      options={[
                        { value: 'en', label: 'English' },
                        { value: 'ar', label: 'العربية' },
                      ]}
                    />
                  )}
                />
              </FormField>
            )}
          </DrawerSection>
        </form>
      </Drawer>

      <ConfirmDialog
        open={confirmDelete}
        destructive
        title={t('users.confirmDelete', { defaultValue: 'Delete this account permanently?' })}
        confirmLabel={t('actions.delete', { ns: 'common', defaultValue: 'Delete' })}
        cancelLabel={t('actions.cancel', { ns: 'common' })}
        loading={deleteUser.isPending}
        onConfirm={() => void onDelete()}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

function PlusIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      className="h-3.5 w-3.5"
      aria-hidden
    >
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}
