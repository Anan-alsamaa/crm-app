import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, Input, toast } from '@yiji/ui';
import { jobProducer } from '../../lib/job-producer.js';

/**
 * "SEND TO YIJI" ON A COUPON THAT WAS ALREADY SENT (owner, 10 Dec 2026).
 *
 * The customer chose a refund instead of the coupon already in their app.
 * Switching "Send to Yiji" to No pulls it back: the workers refuse if it was
 * used, take it out of the app and verify it is gone. The coupon is KEPT,
 * withheld, the ticket stays Compensated (the refund is the compensation), and
 * the group order is free for another coupon. Switching it back to Yes sends
 * the same coupon again.
 */
export interface PullBackRow {
  id: string;
  yiji_coupon_user_id: string | null;
  yiji_coupon_id?: string | number | null;
  yiji_used_order?: string | null;
  removal_status?: string | null;
  removal_detail?: string | null;
  delivery_excluded?: boolean | null;
  delivery_excluded_reason?: string | null;
}

/** Shown only for a coupon in the customer's app, or one pulled back from it. */
export function pullBackApplies(row: PullBackRow): 'sent' | 'pulled-back' | null {
  if (row.removal_status === 'pulled_back' && row.delivery_excluded) return 'pulled-back';
  const removedOrUsed = ['removed', 'not_on_yiji', 'pending', 'used'].includes(
    row.removal_status ?? '',
  );
  if (row.yiji_coupon_user_id && row.yiji_coupon_id && !row.yiji_used_order && !removedOrUsed) {
    return 'sent';
  }
  return null;
}

export function PullBackControl({
  row,
  canEdit,
  onSendAgain,
}: {
  row: PullBackRow;
  canEdit: boolean;
  /** Switch "Send to Yiji" back on (the delivery sweep sends the same coupon). */
  onSendAgain: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const state = pullBackApplies(row);
  const pullBack = useMutation({
    mutationFn: () =>
      jobProducer.pullBackCoupon({ couponApprovalId: row.id, reason: reason.trim() }),
    onSuccess: () => {
      setAsking(false);
      setReason('');
      toast.success(
        t('couponApprovals.pullBackQueued', {
          defaultValue: 'Taking the coupon back from the customer’s app…',
        }),
      );
      void qc.invalidateQueries({ queryKey: ['coupon-approvals'] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  if (!state) return null;

  return (
    <div className="mt-3 rounded-xl bg-secondary/40 px-3.5 py-2.5 ring-1 ring-inset ring-foreground/[0.05]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {t('couponApprovals.sendToYiji', { defaultValue: 'Send to Yiji' })}:{' '}
          {state === 'sent'
            ? t('couponApprovals.sendToYijiYes', { defaultValue: 'Yes - in the customer’s app' })
            : t('couponApprovals.sendToYijiPulledBack', {
                defaultValue: 'No - pulled back from the customer',
              })}
        </span>
        {canEdit && state === 'sent' && !asking && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(true)}>
            {t('couponApprovals.pullBack', { defaultValue: 'Pull back (switch to No)' })}
          </Button>
        )}
        {canEdit && state === 'pulled-back' && (
          <Button type="button" size="sm" variant="ghost" onClick={onSendAgain}>
            {t('couponApprovals.sendAgain', { defaultValue: 'Send again (switch to Yes)' })}
          </Button>
        )}
      </div>
      {state === 'pulled-back' && (row.delivery_excluded_reason || row.removal_detail) && (
        <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
          {[row.delivery_excluded_reason, row.removal_detail].filter(Boolean).join(' · ')}
        </p>
      )}
      {state === 'sent' && row.removal_status === 'failed' && row.removal_detail && (
        <p className="mt-1 text-2xs leading-relaxed text-destructive">{row.removal_detail}</p>
      )}
      {asking && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1">
            <span className="block text-2xs font-medium text-muted-foreground">
              {t('couponApprovals.pullBackReason', {
                defaultValue: 'Why (required) - the ticket stays Compensated',
              })}
            </span>
            <Input
              className="mt-1 h-8 text-xs"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t('couponApprovals.withholdReasonPlaceholder', {
                defaultValue: 'e.g. customer asked for a refund instead',
              })}
            />
          </label>
          <Button
            type="button"
            size="sm"
            disabled={!reason.trim() || pullBack.isPending}
            onClick={() => pullBack.mutate()}
          >
            {t('couponApprovals.pullBackConfirm', { defaultValue: 'Pull back' })}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(false)}>
            {t('actions.cancel', { ns: 'common', defaultValue: 'Cancel' })}
          </Button>
        </div>
      )}
    </div>
  );
}
