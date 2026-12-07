import { useTranslation } from 'react-i18next';
import { cn } from '@yiji/ui';
import { saudiWaNumber } from '../tickets/whatsapp.js';

/**
 * THIS CUSTOMER CANNOT RECEIVE APP NOTIFICATIONS — NUDGE THEM ON WHATSAPP.
 *
 * About a third of customers cannot be reached by push (measured: 39
 * conversations in 14 days; 20 production conversations carry
 * `push_unreachable_at` today). For an AGENT-INITIATED chat that is the whole
 * problem: the customer has no chat window open, so the push was the only thing
 * telling them to look. Without it the agent writes into a thread nobody will
 * ever see.
 *
 * ## Why this is a fallback and not the default
 *
 * Push and WhatsApp are different mechanisms, not competing options, and the
 * asymmetry decides it: **push brings the customer back into the CRM chat;
 * WhatsApp pulls the conversation out of it.** Defaulting to WhatsApp would
 * move support conversations into a channel the CRM cannot see, measure for SLA
 * or report on — quietly undoing the one-chat-surface work.
 *
 * So the nudge goes out on WhatsApp and says "reply in the app": the message is
 * a prompt to come back, not a place to hold the conversation.
 *
 * ## It must never appear on a customer-started chat
 *
 * They are already looking at it. A warning that their notifications are broken
 * would be noise on the one thread where it does not matter — and it would
 * appear on roughly a third of the inbox.
 *
 * No new WhatsApp infrastructure: `saudiWaNumber` and the `wa.me` link are the
 * same ones the ticket page has used since the ops portal proved them out.
 */

export interface PushUnreachableNoticeProps {
  /** Set when the push gateway said this customer is permanently unreachable. */
  pushUnreachableAt: string | null | undefined;
  /** Who opened the chat. Only an agent-initiated one gets the nudge. */
  initiatedBy: 'customer' | 'agent' | null | undefined;
  /** The customer's number, in whatever shape it is stored. */
  phone: string | null | undefined;
  /** Their name (kept for callers; the message no longer uses it). */
  name?: string | null;
  /** The thread, so the WhatsApp message can carry what the agent wrote. */
  messages?: NudgeMessage[];
  className?: string;
}

export interface NudgeMessage {
  sender_type: string;
  content?: string | null;
  is_internal_note?: boolean | null;
  /** null = the automatic welcome, which is not the agent's words. */
  sender_user?: unknown;
}

/**
 * THE AGENT'S OWN WORDS, NOT OUR PROBLEM (owner, 7 Dec 2026: "texting our pain
 * to the customer on whatsapp isnt professional").
 *
 * The WhatsApp message used to say "we sent you a message in the app, open the
 * app" - telling the customer about our notification gap. It now carries what
 * the agent actually wrote: every agent reply since the customer's last
 * message, in order, between a greeting and "you can reply here or in the Yiji
 * app". The automatic welcome, internal notes and attachment-only messages are
 * left out. The agent can still edit it in WhatsApp before sending.
 */
export function whatsAppNudgeText(
  messages: NudgeMessage[] | undefined,
  greeting: string,
  closing: string,
): string {
  const thread = (messages ?? []).filter((m) => !m.is_internal_note);
  let lastCustomer = -1;
  thread.forEach((m, i) => {
    if (m.sender_type === 'customer') lastCustomer = i;
  });
  const replies = thread
    .slice(lastCustomer + 1)
    .filter((m) => m.sender_type === 'agent' && m.sender_user !== null)
    .map((m) => (m.content ?? '').trim())
    .filter(Boolean);
  return [greeting, ...replies, closing].join('\n\n');
}

/**
 * Whether to offer the nudge at all.
 *
 * Exported so the rule is testable on its own: it is three conditions and every
 * one of them is a reason somebody would otherwise see this wrongly.
 */
export function shouldOfferWhatsAppNudge(input: {
  pushUnreachableAt: string | null | undefined;
  initiatedBy: 'customer' | 'agent' | null | undefined;
  phone: string | null | undefined;
}): boolean {
  /* Reachable by push — the ordinary case, and nothing to say. */
  if (!input.pushUnreachableAt) return false;
  /*
   * The CUSTOMER started this. They have the chat open; telling their agent
   * that notifications are broken helps nobody and would show on a third of
   * the inbox. `initiated_by` defaults to `customer`, so an absent value is
   * treated as customer-started rather than assumed to be an agent chat.
   */
  if (input.initiatedBy !== 'agent') return false;
  /* No usable Saudi mobile — there is nothing to open. Offering a dead button
     is worse than offering nothing. */
  return !!saudiWaNumber(input.phone);
}

export function PushUnreachableNotice({
  pushUnreachableAt,
  initiatedBy,
  phone,
  messages,
  className,
}: PushUnreachableNoticeProps) {
  const { t } = useTranslation();

  if (!shouldOfferWhatsAppNudge({ pushUnreachableAt, initiatedBy, phone })) return null;

  const number = saudiWaNumber(phone);
  const message = whatsAppNudgeText(
    messages,
    String(
      t('conversation.pushFallback.greeting', {
        defaultValue: 'Hello, this is Yiji Customer Care.',
      }),
    ),
    String(
      t('conversation.pushFallback.closing', {
        defaultValue: 'You can reply here or in the Yiji app.',
      }),
    ),
  );
  const href = `https://wa.me/${number}?text=${encodeURIComponent(message)}`;

  return (
    <div
      className={cn(
        // A soft warning card on the portal's corner; the wash carries the
        // tone, no outline.
        'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[1.25rem]',
        'bg-warning/[0.08] px-4 py-2.5 ring-1 ring-inset ring-warning/20',
        'text-xs leading-relaxed text-foreground',
        className,
      )}
    >
      <span className="min-w-0 flex-1">
        {t('conversation.pushFallback.notice', {
          defaultValue:
            'This customer cannot receive app notifications — they may not know you wrote.',
        })}
      </span>
      {/* A LINK, not a button: it opens WhatsApp, and a middle-click or a long
          press should behave the way every other outbound link does. */}
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className={cn(
          // A usable action: the soft brand pill, the toolbar's height.
          'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3.5',
          'bg-primary/10 font-semibold text-primary transition-colors duration-fast',
          'hover:bg-primary/[0.17] active:bg-primary/[0.24]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        )}
      >
        {t('conversation.pushFallback.action', { defaultValue: 'Nudge on WhatsApp' })}
      </a>
    </div>
  );
}
