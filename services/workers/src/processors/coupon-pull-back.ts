import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { readItem, updateItem } from '@directus/sdk';
import { couponIsRemoved, isYijiRefused, type CouponRemoveJob } from '@yiji/shared-types';
import type { YijiDirectusClient } from '@yiji/shared-config';
import { describeError } from '../lib/errors.js';
import type { YijiCouponRemover } from '../lib/yiji-coupon-remover.js';
import { describeRefusal } from './coupon-push.js';
import {
  processCouponRemoveJob,
  resolveCouponCustomer,
  type CouponRemoveDeps,
  type RemoveOutcome,
  type RemoveRow,
} from './coupon-remove.js';

/**
 * PULL A SENT COUPON BACK (owner, 10 Dec 2026).
 *
 * Edit coupon -> "Send to Yiji" switched from Yes to No on a coupon that is
 * already in the customer's app: the customer chose a refund instead. The same
 * safe steps as a removal (refused if already used; removed from the app and
 * VERIFIED gone), but the coupon is KEPT:
 *   - withheld (`delivery_excluded`, the reason typed), status back to
 *     `approved` with no grant - nobody holds it;
 *   - `removal_status = 'pulled_back'`: the ticket stays Compensated (the
 *     refund is the compensation) and the group order is free for a new coupon;
 *   - its Yiji coupon id is kept, so switching "Send to Yiji" back on ASSIGNS
 *     the same coupon again (coupon-push), never creating a second one.
 * Withheld is marked FIRST, so a delivery that starts now stands down; every
 * failure puts the flag back, because the coupon is still the customer's.
 */
export type PullBackOutcome =
  | 'not-found'
  | 'already-removed'
  | 'already-pulled-back'
  | 'not-sent'
  | 'pulled-back'
  | 'used'
  | 'failed';

export interface PullBackDeps {
  directus: YijiDirectusClient;
  logger: Logger;
  remover: YijiCouponRemover | null;
  redirectCouponsTo?: string;
  now?: () => Date;
}

type PullBackRow = RemoveRow & {
  delivery_excluded: boolean | null;
  yiji_coupon_id: string | number | null;
};

const present = (v: string | number | null | undefined): string | null =>
  v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim();

export async function pullBackCoupon(
  args: { couponApprovalId: string; removedBy: string; reason: string; lastAttempt: boolean },
  deps: PullBackDeps,
): Promise<PullBackOutcome> {
  const { directus, logger, remover, redirectCouponsTo } = deps;
  const now = () => (deps.now ? deps.now() : new Date()).toISOString();
  const { couponApprovalId: id, removedBy, reason, lastAttempt } = args;

  const row = (await directus.request(
    readItem('coupon_approvals' as never, id, {
      fields: [
        'id',
        'status',
        'coupon_code',
        'title',
        'customer_phone',
        { ticket: ['id'] },
        { contact: ['phone', 'external_customer_id'] },
        'yiji_coupon_user_id',
        'yiji_coupon_id',
        'removal_status',
        'delivery_excluded',
      ],
    } as never),
  )) as unknown as PullBackRow | null;
  if (!row) {
    logger.warn({ id }, 'coupon pull-back: no such coupon');
    return 'not-found';
  }
  if (couponIsRemoved(row)) return 'already-removed';
  const patch = (data: Record<string, unknown>) =>
    directus.request(updateItem('coupon_approvals' as never, id, data as never));

  const grant = present(row.yiji_coupon_user_id);
  if (!grant) {
    if (row.removal_status === 'pulled_back' && row.delivery_excluded) return 'already-pulled-back';
    /* Never reached the app: nothing to take back. The plain "don't send"
       switch is the tool for that, so say so rather than guess. */
    return 'not-sent';
  }
  /* Without its Yiji coupon id it could never be sent again - refuse BEFORE
     touching anything rather than take it back one way only. */
  if (!present(row.yiji_coupon_id)) {
    await patch({
      removal_detail:
        'Not pulled back: the CRM does not know this coupon’s Yiji id, so it could not be sent again. Use "Not Compensated" on the ticket to remove it.',
    });
    return 'failed';
  }

  /* Withheld FIRST: a delivery that starts now sees it and stands down. */
  await patch({ delivery_excluded: true, delivery_excluded_reason: reason, removal_detail: null });

  const keep = async (status: 'used' | 'failed', detail: string): Promise<PullBackOutcome> => {
    /* Still the customer's coupon: undo the withhold, say why on the row. */
    await patch({
      delivery_excluded: false,
      delivery_excluded_reason: null,
      removal_status: status,
      removal_detail: detail,
      removed_at: null,
    });
    logger.warn({ id, code: row.coupon_code, detail }, 'coupon NOT pulled back');
    return status;
  };

  if (!remover) {
    return keep(
      'failed',
      'Taking a coupon out of the Yiji app is not set up on this server - it is still in the customer’s app.',
    );
  }
  try {
    const userId = await resolveCouponCustomer(remover, row, redirectCouponsTo);
    if (!userId) {
      return keep(
        'failed',
        'The customer’s Yiji account could not be found to check this coupon. It was NOT pulled back.',
      );
    }
    const usedOn = await remover.usedOnOrder(userId, grant);
    if (usedOn) {
      return keep(
        'used',
        `Already used by the customer on order ${usedOn} - it cannot be pulled back.`,
      );
    }
    const before = await remover.wallet(userId);
    const inApp = before.held.includes(grant) || before.active.includes(grant);
    if (inApp) {
      try {
        await remover.removeGrant(grant);
      } catch (err) {
        if (!isYijiRefused(err)) throw err;
        return keep(
          'failed',
          `Yiji refused to take it back: ${describeRefusal(err.body)}. It is still in the customer’s app.`,
        );
      }
      const after = await remover.wallet(userId);
      if (after.held.includes(grant) || after.active.includes(grant)) {
        return keep('failed', 'Yiji accepted, but the coupon is still in the customer’s app.');
      }
    }
    await patch({
      status: 'approved',
      yiji_coupon_user_id: null,
      removal_status: 'pulled_back',
      removed_by: removedBy,
      removed_reason: reason,
      removed_at: now(),
      removal_detail: inApp
        ? `Pulled back from the customer’s Yiji app (grant ${grant}) - verified gone. Kept; can be sent again.`
        : `It was no longer in the customer’s Yiji app (grant ${grant}). Kept; can be sent again.`,
    });
    logger.info({ id, grant, userId, inApp }, 'coupon pulled back from the customer’s Yiji app');
    return 'pulled-back';
  } catch (err) {
    if (!lastAttempt) throw err;
    return keep(
      'failed',
      `Yiji could not be reached (${describeError(err)}). It was NOT pulled back.`,
    );
  }
}

/**
 * The `remove` job, either way: a plain removal ("Not Compensated" on the
 * ticket) or, with `mode: 'pull_back'`, a pull-back from Edit coupon. A job
 * queued before this existed has no mode and is a removal.
 */
export async function processCouponRemoveOrPullBack(
  job: Job<CouponRemoveJob>,
  deps: CouponRemoveDeps,
): Promise<RemoveOutcome | PullBackOutcome> {
  if (job.data.mode !== 'pull_back') return processCouponRemoveJob(job, deps);
  const { couponApprovalId, removedBy, reason } = job.data;
  const lastAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);
  return pullBackCoupon({ couponApprovalId, removedBy, reason, lastAttempt }, deps);
}
