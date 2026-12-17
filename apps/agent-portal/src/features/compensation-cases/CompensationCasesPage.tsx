import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { cn, EmptyState, Skeleton, TicketIcon, Toolbar, ToolbarSpacer } from '@yiji/ui';
import { caseLoggedBy } from '@yiji/shared-types';
import { useAuth } from '../../lib/auth/AuthContext.js';
import { compensationCases } from '../../lib/compensation-cases-client.js';
import { CaseCard, V2_CASES_QUERY } from '../tickets/V2CompensationPanel.js';

type View = 'open' | 'decided';

/**
 * YIJI V2 COMPENSATION CASES (owner, 17 Dec 2026: "dont need a ticket").
 *
 * Every case V2 opens - a late delivery, a slow kitchen, a complaint from the
 * app - lands here, not on a ticket. The WeCare Supervisor, the WeCare Admin
 * and the Administrator (`approve_compensation_cases`) approve or reject it;
 * an approved case becomes the customer's coupon on V2, and the CRM sends the
 * customer V2's message in their chat.
 *
 * `?case=<id>` (the escalation notification's link) scrolls to that case.
 */
export function CompensationCasesPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [params] = useSearchParams();
  const focus = params.get('case');
  const [view, setView] = useState<View>('open');
  const q = useQuery({
    queryKey: [V2_CASES_QUERY, 'queue', view],
    queryFn: () => compensationCases.queue(view),
    refetchInterval: 60_000,
  });
  const cases = q.data?.cases ?? [];

  useEffect(() => {
    if (!focus || !cases.length) return;
    document.getElementById(`v2-case-${focus}`)?.scrollIntoView({ block: 'center' });
  }, [focus, cases.length]);

  return (
    <div className="flex h-full flex-col">
      <Toolbar>
        <h1 className="text-sm font-semibold tracking-tight text-foreground">
          {t('v2Cases.title', { defaultValue: 'Compensation cases' })}
        </h1>
        <ToolbarSpacer />
        <div className="flex items-center gap-1.5" role="group">
          {(['open', 'decided'] as const).map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => setView(v)}
              aria-pressed={view === v}
              className={cn(
                'inline-flex h-8 items-center rounded-full px-3.5 text-xs font-semibold transition-colors duration-fast ease-out',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                view === v
                  ? 'bg-ink text-ink-foreground'
                  : 'bg-primary/10 text-primary hover:bg-primary/[0.17]',
              )}
            >
              {v === 'open'
                ? t('v2Cases.open', { defaultValue: 'Waiting for a decision' })
                : t('v2Cases.decided', { defaultValue: 'Decided' })}
            </button>
          ))}
        </div>
      </Toolbar>

      <div className="agent-gutter min-h-0 flex-1 overflow-auto pb-8 pt-3">
        {q.isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-40 w-full rounded-2xl" />
            ))}
          </div>
        ) : q.isError ? (
          <div className="rounded-2xl bg-card shadow-soft ring-1 ring-foreground/[0.06]">
            <EmptyState
              icon={<TicketIcon size={24} />}
              title={t('v2Cases.loadFailed', { defaultValue: 'Could not load the cases.' })}
              description={t('v2Cases.retry', { defaultValue: 'Try again in a moment.' })}
            />
          </div>
        ) : cases.length === 0 ? (
          <div className="rounded-2xl bg-card shadow-soft ring-1 ring-foreground/[0.06]">
            <EmptyState
              icon={<TicketIcon size={24} />}
              title={
                view === 'open'
                  ? t('v2Cases.noneOpen', { defaultValue: 'No case is waiting for a decision.' })
                  : t('v2Cases.noneDecided', { defaultValue: 'No decided cases yet.' })
              }
              description={t('v2Cases.hint', {
                defaultValue:
                  'Yiji V2 opens a case for a late delivery, a slow kitchen or a complaint. Nothing reaches the customer before it is approved here.',
              })}
            />
          </div>
        ) : (
          <ul className="space-y-3" data-testid="v2-cases-list">
            {cases.map((c) => (
              <li
                key={c.case_id}
                id={`v2-case-${c.case_id}`}
                className={cn(
                  'rounded-2xl',
                  focus === c.case_id && 'ring-2 ring-primary/50 ring-offset-2',
                )}
              >
                <CaseCard
                  c={c}
                  ticketId={null}
                  canAct={view === 'open'}
                  ownCase={caseLoggedBy(c, user?.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
