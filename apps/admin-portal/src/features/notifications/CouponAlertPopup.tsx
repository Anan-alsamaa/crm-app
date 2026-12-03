import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, Modal, formatRelative } from '@yiji/ui';
import { useMarkNotificationRead, type NotificationRow } from './api.js';

/** The worker's coupon safety alerts (misuse, overuse, not Private). */
export const COUPON_ALERT_KIND = 'coupon_misuse';

/** The coupon codes an alert names (the worker sends them in `payload.codes`). */
export function alertCodes(n: NotificationRow): string[] {
  const codes = (n.payload as { codes?: unknown } | null | undefined)?.codes;
  return Array.isArray(codes) ? codes.filter((c): c is string => typeof c === 'string' && !!c) : [];
}

/** Coupon approvals opened on one coupon (`?code=`), or the plain page. */
export function couponLink(code?: string): string {
  return code ? `/coupon-approvals?code=${encodeURIComponent(code)}` : '/coupon-approvals';
}

export function isCouponAlert(n: NotificationRow): boolean {
  return !n.read_at && n.payload?.kind === COUPON_ALERT_KIND;
}

/** A short two-tone chime. Browsers may refuse sound before a click - then silent. */
function chime(): void {
  try {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    [880, 660].forEach((hz, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = hz;
      const at = ctx.currentTime + i * 0.18;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.2, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.17);
    });
    window.setTimeout(() => void ctx.close().catch(() => undefined), 800);
  } catch {
    /* no sound is fine */
  }
}

/**
 * COUPON ALERT POPUP (owner, 3 Dec 2026: "it should be a different type of
 * alert notification maybe like a popup in the page").
 *
 * A coupon used more times than allowed, used by another customer, or not
 * Private on Yiji must not wait in the bell. Any UNREAD coupon alert opens this
 * centred popup on whatever page the Administrator is on (and at sign-in), and
 * it stays until they press "Got it" or "Open coupon approvals" - both mark it
 * read. Several alerts show as one list. Same 30-second poll as the bell, so no
 * new server or Yiji load. Only the Administrators receive these alerts.
 */
export function CouponAlertPopup({ list }: { list: NotificationRow[] }): JSX.Element | null {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const markRead = useMarkNotificationRead();
  const alerts = list.filter(isCouponAlert);
  const heard = useRef(new Set<string>());

  useEffect(() => {
    const fresh = alerts.filter((a) => !heard.current.has(a.id));
    if (!fresh.length) return;
    fresh.forEach((a) => heard.current.add(a.id));
    chime();
  }, [alerts]);

  if (!alerts.length) return null;

  /* The red button opens THE coupon when the alerts name exactly one. */
  const codes = [...new Set(alerts.flatMap(alertCodes))];
  const open = async (code?: string) => {
    await acknowledge();
    navigate(couponLink(code));
  };

  const acknowledge = async () => {
    await Promise.all(alerts.map((a) => markRead.mutateAsync(a.id).catch(() => null)));
  };

  const title =
    alerts.length === 1
      ? alerts[0]!.title
      : t('couponAlert.many', {
          count: alerts.length,
          defaultValue: `${alerts.length} coupon alerts`,
        });

  return (
    <Modal
      open
      /* Esc and the backdrop do nothing: it stays until the x or "Open coupon
         approvals" (owner, 3 Dec 2026: "have the x button to close and remove
         the got it"). Both mark it read. Our own x, not the Modal's, because
         the Modal's also fires on Esc / backdrop. */
      onClose={() => undefined}
      hideChrome
      size="md"
      /* panelClassName REPLACES the Modal's bg-card - keep the panel solid. */
      panelClassName="bg-card border-t-4 border-destructive"
    >
      <div className="relative px-8 pb-6 pt-7">
        <button
          type="button"
          onClick={() => void acknowledge()}
          aria-label={t('couponAlert.close', { defaultValue: 'Close' })}
          className="absolute end-4 top-4 z-10 inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-[transform,background-color,color] duration-fast ease-out hover:bg-secondary hover:text-foreground active:scale-[0.94]"
        >
          <svg
            aria-hidden
            className="h-4 w-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
        <h2 className="flex items-center gap-2 pe-8 font-display text-xl font-bold tracking-tight text-destructive">
          <svg
            aria-hidden
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
            <path d="M12 9v4M12 17h.01" />
          </svg>
          {title}
        </h2>
        <p className="mt-1.5 text-sm text-muted-foreground">
          {t('couponAlert.hint', {
            defaultValue: 'A coupon safety check found a problem. Please review it.',
          })}
        </p>
        <ul className="mt-5 max-h-[50vh] space-y-3 overflow-auto" data-testid="coupon-alert-list">
          {alerts.map((a) => (
            <li
              key={a.id}
              className="rounded-lg bg-destructive/5 px-4 py-3 ring-1 ring-destructive/15"
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm font-semibold text-foreground">{a.title}</span>
                <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                  {formatRelative(a.date_created)}
                </span>
              </div>
              <p className="mt-1 whitespace-pre-line break-words text-sm text-foreground/90">
                {a.body}
              </p>
              {alertCodes(a).length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {alertCodes(a).map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => void open(c)}
                      className="rounded-full bg-card px-2.5 py-0.5 font-mono text-2xs font-semibold text-destructive ring-1 ring-destructive/25 transition-[background-color,box-shadow] duration-fast ease-out hover:bg-destructive/10 hover:ring-destructive/40"
                    >
                      {c}
                    </button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Button
            variant="destructive"
            onClick={() => void open(codes.length === 1 ? codes[0] : undefined)}
          >
            {t('couponAlert.open', { defaultValue: 'Open coupon approvals' })}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
