import {
  createContext,
  useContext,
  useEffect,
  useState,
  useRef,
  useCallback,
  useMemo,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog, toast } from '@yiji/ui';
import type { AuthUser } from '@yiji/shared-config';
import { aggregate, readItems } from '@directus/sdk';
import {
  PRIVILEGES,
  ROLE_SPECIFIC_PRIVILEGES,
  effectivePrivileges,
  opensPortal,
  type Privilege,
} from '@yiji/shared-types';
import { auth, directus } from '../directus.js';
import { disconnectSocket, setSessionExpiredHandler } from '../socket.js';

/** Tabs of the same browser tell each other about a sign-out. */
const SIGN_OUT_CHANNEL = 'yiji-agent-sign-out';

interface AuthState {
  user: AuthUser | null;
  loading: boolean;
  /**
   * What this person's role may be OFFERED, from their app_roles row. Null
   * until resolved, and null for a role with no row (the code-defined Agent
   * and Admin roles — see `can`).
   */
  privileges: Record<string, boolean> | null;
  /** True when the role grants `priv`. The project owner holds everything. */
  can: (priv: Privilege) => boolean;
  /** Directus admin_access — the project owner. */
  isOwner: boolean;
  /** True when at least one screen in THIS portal is open to them. */
  canUsePortal: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: (opts?: { handover?: boolean }) => Promise<void>;
  /**
   * The Sign out BUTTON: with open chats it first asks "Hand them over and sign
   * out" (owner, 29 Nov 2026); with none it signs out straight away.
   */
  signOut: () => void;
  /** FR-001 — email a Directus reset link. Never throws (no account enumeration). */
  requestPasswordReset: (email: string, resetUrl?: string) => Promise<void>;
  /** FR-001 — set a new password from an emailed reset token. */
  resetPassword: (token: string, password: string) => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [privileges, setPrivileges] = useState<Record<string, boolean> | null>(null);

  /**
   * The role's privileges, or null when it has none of its own. Failures
   * resolve to null rather than throwing: a portal that refuses to render
   * because a lookup blipped is worse than one that briefly offers a page
   * Directus will refuse anyway.
   */
  const loadPrivileges = useCallback(async (me: AuthUser | null) => {
    const roleId = me?.role?.id;
    if (!roleId) {
      setPrivileges(null);
      return null;
    }
    try {
      const rows = (await directus.request(
        readItems(
          'app_roles' as never,
          { filter: { directus_role: { _eq: roleId } }, fields: ['privileges'], limit: 1 } as never,
        ),
      )) as unknown as Array<{ privileges: Record<string, boolean> | null }>;
      /* EFFECTIVE: the Administrator's fine-grained keys fill in from their
         defaults (owner, 2026-10-06). No row stays null — the legacy roles. */
      const next = rows[0] ? effectivePrivileges(rows[0].privileges, me?.role?.name) : null;
      setPrivileges(next);
      return next;
    } catch {
      setPrivileges(null);
      return null;
    }
  }, []);

  // On mount, restore the session from the httpOnly refresh cookie (H-2): the
  // access token is in memory only, so it's gone after a reload — refresh first.
  useEffect(() => {
    let active = true;
    void (async () => {
      const me = await auth.restore();
      if (!active) return;
      setUser(me);
      // Privileges before loading:false, so nothing renders a nav it is about
      // to have to take items out of.
      await loadPrivileges(me);
      if (active) setLoading(false);
    })();
    return () => {
      active = false;
    };
  }, [loadPrivileges]);

  // When the gateway rejects our token (session expired / invalid), the socket
  // layer fires this once. Drop the dead session and let ProtectedRoute bounce
  // to /login, with a clear message — so a stale token never masquerades as
  // "messaging/attachments are broken".
  useEffect(() => {
    setSessionExpiredHandler(() => {
      toast.error(
        t('auth.sessionExpired', { defaultValue: 'Your session expired. Please sign in again.' }),
      );
      /*
       * Drop the session LOCALLY. Deliberately no `auth.logout()` here.
       *
       * Calling it revoked the refresh cookie on the server — which is right
       * when the session really is dead, and catastrophic when it is not. The
       * gateway rejects a handshake with "missing token" for a reason that has
       * nothing to do with the session being invalid: on a page reload the
       * in-memory access token is briefly empty, and whatever opened the socket
       * first got rejected. That turned a momentary race into a hard sign-out,
       * because the still-valid cookie had been destroyed on the way past and
       * signing in again was the only way back.
       *
       * `getToken` now refreshes before handing over an empty token, so this
       * path should only be reached by a genuinely expired session — in which
       * case the cookie is already worthless and there is nothing to revoke.
       */
      setUser(null);
    });
    return () => setSessionExpiredHandler(null);
  }, [t]);

  const login = useCallback(
    async (email: string, password: string) => {
      await auth.login(email, password);
      const me = await auth.me();
      setUser(me);
      await loadPrivileges(me);
    },
    [loadPrivileges],
  );

  /** This tab only: socket, session, saved views. */
  const signOutHere = useCallback(async (opts: { handover?: boolean } = {}) => {
    // Drop the realtime socket BEFORE revoking the token. The gateway only
    // checks the token on the initial handshake, so without this the socket
    // would survive logout — agent stays "online" from the widget's POV
    // until the tab is reloaded or closed.
    disconnectSocket(opts);
    await auth.logout();
    /* Saved page views reset on sign-out (owner, 2026-10-11): Agent
       performance keeps its date range and filters until the person signs out,
       then opens on its defaults again. The Tickets date range the same
       (owner, 2026-10-15). */
    try {
      for (const k of Object.keys(sessionStorage)) {
        if (k.startsWith('agent-performance:') || k.startsWith('agent-tickets:'))
          sessionStorage.removeItem(k);
      }
    } catch {
      /* storage unavailable: nothing was saved */
    }
    setUser(null);
    setPrivileges(null);
  }, []);

  /*
   * SIGN OUT = EVERY TAB OF THIS PERSON IN THIS BROWSER (owner, 2 Dec 2026).
   * Sessions are per tab, so signing out used to leave the other tabs signed
   * in but cut off - they looked alive and queued replies. Now the other tabs
   * are told, and each signs itself out properly and shows the login page.
   * Only the SAME person's tabs: another account in another tab is left alone.
   */
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = user?.id ?? null;
  const logout = useCallback(
    async (opts: { handover?: boolean } = {}) => {
      const who = userIdRef.current;
      await signOutHere(opts);
      try {
        const bc = new BroadcastChannel(SIGN_OUT_CHANNEL);
        /* The choice travels with it: the server hands the chats over when the
         LAST tab of this person goes, so every tab must carry it. */
        bc.postMessage({ type: 'signed-out', userId: who, handover: opts.handover === true });
        bc.close();
      } catch {
        /* no BroadcastChannel: only this tab signs out, as before */
      }
    },
    [signOutHere],
  );
  useEffect(() => {
    let bc: BroadcastChannel;
    try {
      bc = new BroadcastChannel(SIGN_OUT_CHANNEL);
    } catch {
      return;
    }
    bc.onmessage = (
      e: MessageEvent<{ type?: string; userId?: string | null; handover?: boolean }>,
    ) => {
      const mine = userIdRef.current;
      if (e.data?.type !== 'signed-out' || !mine || e.data.userId !== mine) return;
      toast(t('auth.signedOutElsewhere', { defaultValue: 'You signed out in another tab.' }));
      void signOutHere({ handover: e.data.handover === true });
    };
    return () => bc.close();
  }, [signOutHere, t]);

  /*
   * HAND THEM OVER AND SIGN OUT (owner, 29 Nov 2026: "sign out should be
   * manually handed over by agent or auto handed after 90 sec"). Signing out
   * with open chats asks first; confirming moves them NOW, so no customer
   * waits 90 s on an agent who has left. Closing the tab or losing the
   * connection keeps the 90 s grace, which a reload or a network blip needs.
   * If the count cannot be read, sign-out works exactly as before.
   */
  const [handoverAsk, setHandoverAsk] = useState<number | null>(null);
  const [handingOver, setHandingOver] = useState(false);
  const signOut = useCallback(() => {
    void (async () => {
      let open = 0;
      try {
        const rows = (await directus.request(
          aggregate('conversations' as never, {
            aggregate: { count: '*' },
            query: {
              filter: { assigned_agent: { _eq: '$CURRENT_USER' }, status: { _eq: 'open' } },
            },
          }) as never,
        )) as Array<{ count: number | string }>;
        open = Number(rows?.[0]?.count ?? 0);
      } catch {
        open = 0;
      }
      if (open > 0) setHandoverAsk(open);
      else await logout();
    })();
  }, [logout]);

  // Password reset is deliberately session-less: it runs on the same shared
  // Directus client but never touches `user` — you are still signed out until
  // you sign in with the new password.
  const requestPasswordReset = useCallback(
    (email: string, resetUrl?: string) => auth.requestPasswordReset(email, resetUrl),
    [],
  );
  const resetPassword = useCallback(
    (token: string, password: string) => auth.resetPassword(token, password),
    [],
  );

  const isOwner = user?.admin_access === true;
  /**
   * The code-defined Agent and Admin roles have no app_roles row, so their
   * privileges read as null. They are legacy: every person is meant to sit on
   * an app role now. Until the last of them is moved, treat them as a full
   * agent rather than locking out an account nobody has migrated yet.
   */
  const legacyAgent = !!user?.role && ['Agent', 'Admin'].includes(user.role.name);
  /* Every shared privilege, and the Administrator's fine-grained ones at their
     defaults — so the legacy roles gain nothing they did not have (2026-10-06). */
  const legacyPrivileges = useMemo(
    () =>
      legacyAgent
        ? effectivePrivileges(
            Object.fromEntries(PRIVILEGES.map((k) => [k, true])),
            user?.role?.name,
          )
        : null,
    [legacyAgent, user?.role?.name],
  );
  const can = useCallback(
    (priv: Privilege): boolean =>
      /* Holding everything does not imply a role-specific switch (Busy). */
      ROLE_SPECIFIC_PRIVILEGES.includes(priv)
        ? privileges?.[priv] === true
        : isOwner ||
          (privileges === null && legacyPrivileges?.[priv] === true) ||
          privileges?.[priv] === true,
    [isOwner, legacyPrivileges, privileges],
  );
  const canUsePortal =
    isOwner || (legacyAgent && privileges === null) || opensPortal(privileges, 'agent');

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        privileges,
        can,
        isOwner,
        canUsePortal,
        login,
        logout,
        signOut,
        requestPasswordReset,
        resetPassword,
      }}
    >
      {children}
      <ConfirmDialog
        open={handoverAsk !== null}
        title={t('auth.handover.title', {
          defaultValue: 'You have {{count}} open chat(s)',
          count: handoverAsk ?? 0,
        })}
        description={t('auth.handover.body', {
          defaultValue:
            'They will be handed to an available agent now, so no customer waits for you. You will see where each one went when you sign back in.',
        })}
        confirmLabel={t('auth.handover.confirm', { defaultValue: 'Hand them over and sign out' })}
        cancelLabel={t('auth.handover.cancel', { defaultValue: 'Stay signed in' })}
        loading={handingOver}
        onCancel={() => setHandoverAsk(null)}
        onConfirm={() => {
          setHandingOver(true);
          void logout({ handover: true }).finally(() => {
            setHandingOver(false);
            setHandoverAsk(null);
          });
        }}
      />
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
