/**
 * Report formats shared across the portals.
 *
 * Today that is the operations team's complaints report, which the admin
 * portal shows in full and the agent portal shows scoped to the signed-in
 * agent. Anything both portals must agree on belongs here; anything only one
 * of them needs stays in that app.
 */
export {
  buildComplaintsSheets,
  COMPLAINT_COLUMN_KEYS,
  COMPLAINT_COLUMN_LABELS,
  COMPLAINT_COLUMN_LAYOUT,
  complaintCell,
  countUnmappedComplaints,
  filterComplaintRows,
  isoWeek,
  moveColumn,
  reconcileColumnOrder,
  loadColumnOrder,
  saveColumnOrder,
  TICKET_REPORT_ORDER_KEY,
  COMPENSATION_REPORT_ORDER_KEY,
  LATE_ORDERS_REPORT_ORDER_KEY,
  joinComplaintStores,
  reportFilename,
  splitLocalDateTime,
  type ComplaintColumnKey,
  type ComplaintColumnLayout,
  type ComplaintReportRow,
  type Translate,
  compensationLabel,
  isCompensated,
} from './complaints.js';
export { toCsv, rowsToCsv, downloadCsv, exportCsv, type CsvColumn } from './csv.js';

export {
  buildWorkbook,
  downloadWorkbook,
  type CellValue,
  type Sheet,
  type SheetColumn,
} from './xlsx.js';

export {
  parseTicketsCells,
  parseTicketsCsv,
  parseTicketsXlsx,
  toComplaintDate,
  toNumberCell,
  isBlankCell,
  ticketPayloadFromCsvRow,
  type TicketPayloadContext,
  type TicketCsvRow,
  type ParseTicketsResult,
} from './import-csv.js';

export {
  agentPerformance,
  firstResponseSec,
  timeToSolveSec,
  metFirstResponse,
  splitBySla,
  formatDuration,
  awaitingCustomer,
  agentInitiatedSummary,
  withBusinessHours,
  type ChatTiming,
  type AgentPerformanceRow,
  type AgentInitiatedSummary,
} from './agent-performance.js';

export {
  comparisonRows,
  dailyTrend,
  performanceSummary,
  type ComparisonRow,
  type DailyPoint,
  type PerformanceSummary,
} from './agent-performance-view.js';

export {
  COMPENSATION_FILTER_VALUES,
  distinctValues,
  filterTickets,
  isEmptyFilter,
  matchesTicketFilter,
  type FilterableTicketRow,
  type TicketFilterCriteria,
} from './ticket-filter.js';

export {
  ticketSolveSpan,
  ticketSolveSec,
  ticketChatSession,
  type TicketSolveInput,
  type TicketSolveSpan,
} from './ticket-solve.js';

export {
  conversationTimestamps,
  type ConversationTimestamps,
  type TimingMessage,
} from './chat-timings.js';
export {
  chatSessions,
  sessionInRange,
  sessionTimingRows,
  sessionRating,
  type ChatSession,
  type SessionMessage,
  type SessionConversation,
  type SessionTimingRow,
} from './chat-sessions.js';

export { chatHandoffs, missedOffers, type ChatHandoff, type RoutingEvent } from './handoffs.js';

export {
  excelSerialToIsoDate,
  excelSerialToTime,
  readXlsxRows,
  type XlsxCell,
} from './xlsx-read.js';

export { buildComplaintsTemplate, type ComplaintsTemplateInput } from './complaints-template.js';

/* Coupon approval outcomes — shared so a supervisor's numbers and an agent's
   numbers are the same numbers. */
export {
  couponOutcomes,
  couponOutcomesByAgent,
  couponRate,
  type CouponAgentRow,
  type CouponApprovalFact,
  type CouponOutcome,
} from './coupon-approvals.js';
export { couponSar, couponWorth } from './coupon-value.js';
export type { CouponValueFact, CouponWorth, CouponSideTotal } from './coupon-value.js';

/* Large `_in` filters. A browser query string that carries hundreds of ids is
   rejected by CloudFront with a 414 before Directus ever sees it — a fault that
   only appears once real data grows past the limit. See chunk-ids.ts. */
export { chunkIds, readChunked, IN_FILTER_CHUNK } from './chunk-ids.js';

/* The agent-performance search, coupon stages and opening range — one copy for
   both portals (owner, 2026-10-12), so a search finds the same rows whichever
   portal it is typed into. */
export {
  couponStage,
  defaultPerformanceRange,
  matchesSearch,
  mean,
  median,
  phoneQueryDigits,
  type CouponStage,
  type SearchableRow,
} from './performance-search.js';
