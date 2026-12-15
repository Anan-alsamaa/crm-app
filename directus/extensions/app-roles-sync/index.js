/**
 * Directus hook: app-roles-sync.
 *
 * The Roles page in the admin portal edits `app_roles` rows — a name, a set of
 * privilege ticks, an optional brand restriction. A row DESCRIBES a role; this
 * extension is what makes it real: on every save it materializes the row into a
 * Directus role + policy + permission set, built from a fixed catalog of
 * permission blocks.
 *
 * Why an extension rather than the portal writing permissions itself: managing
 * `directus_permissions` requires admin_access, and handing an admin token to a
 * browser (or parking one in a gateway env var) widens the blast radius of any
 * portal compromise to the whole permission system. This code runs inside
 * Directus with server-side authority, the portal only ever writes a
 * declarative row, and the ceiling of what a custom role can be granted is the
 * CATALOG below — which contains business permissions only. Nothing here can
 * mint admin_access, touch settings, or edit permissions themselves, no matter
 * what a row claims.
 *
 * Sync is FULL REPLACE: the policy's permissions are rebuilt from the row on
 * every save. Hand-editing a materialized role's permissions in Directus is
 * therefore futile by design — the row is the source of truth, same contract as
 * the bootstrap's roles.ts (whose filter shapes this file mirrors; keep the two
 * in sync when either changes).
 *
 * Built-in roles (Administrator, Admin, Agent, svc-*) are never touched: rows
 * flagged `builtin` are display-only and RESERVED names are refused outright.
 */
export default ({ filter, action }, { services, database, getSchema, logger }) => {
  const { RolesService, PoliciesService, PermissionsService } = services;

  const log = (msg) => logger?.info?.(`app-roles-sync: ${msg}`);
  const warn = (msg) => logger?.warn?.(`app-roles-sync: ${msg}`);

  /**
   * A rejection the API reports as 400, not 500.
   *
   * Directus's error middleware calls `isDirectusError(err)` and answers 500 to
   * anything that fails it — so a plain `new Error('bad input')` thrown from a
   * filter hook tells the caller the SERVER broke when the PAYLOAD was wrong.
   *
   * `isDirectusError` tests for `Symbol.for('directus-error')`, and it must sit
   * on the PROTOTYPE: setting `err[Symbol.for('directus-error')] = true` on the
   * instance is not seen, and neither are `status`/`code` on their own. All
   * three were measured against Directus 11 before this was written.
   *
   * `@directus/errors` is not resolvable from a bare hook (it is bundled inside
   * @directus/api), so the shape is reproduced here rather than imported.
   */
  class ValidationError extends Error {
    constructor(message, code = 'INVALID_PAYLOAD') {
      super(message);
      this.name = 'DirectusError';
      this.code = code;
      this.status = 400;
      this.extensions = {};
    }
  }
  Object.defineProperty(ValidationError.prototype, Symbol.for('directus-error'), {
    value: true,
  });

  /** 403 for "you may not touch this", as distinct from "your input is wrong". */
  class ForbiddenishError extends ValidationError {
    constructor(message) {
      super(message, 'INVALID_PAYLOAD');
      this.status = 403;
    }
  }

  /* ── mirrors of directus/bootstrap/src/roles.ts (keep in sync) ────────── */

  const ASSIGNED_OR_UNASSIGNED = {
    _or: [
      { assigned_agent: { _eq: '$CURRENT_USER' } },
      { assigned_agent: { _null: true } },
      {
        // The _nnull guard is load-bearing: for a team-less viewer,
        // `$CURRENT_USER.team` is null and a bare _eq degenerates into an
        // IS NULL predicate that matches most of the inbox.
        _and: [
          { assigned_team: { _nnull: true } },
          { assigned_team: { _eq: '$CURRENT_USER.team' } },
        ],
      },
    ],
  };
  /*
   * THE SAME THREE WAYS, PLUS: anybody may READ a CLOSED chat (ops,
   * 2026-10-04). Mirrors ASSIGNED_UNASSIGNED_OR_SOLVED in
   * directus/bootstrap/src/roles.ts — `scripts/check-permission-drift.mjs`
   * fails if one moves without the other.
   *
   * Narrower than the widening refused on 2026-09-14: that protected a LIVE
   * thread somebody owns, and a solved chat is finished work with no owner left
   * to respect. An agent still cannot see a colleague's OPEN chat.
   *
   * All three legacy spellings are named. `normaliseConversationStatus`
   * collapses the vocabulary to `open | solved`, but the column has also held
   * `resolved` and `closed` — matching RESUMABLE_STATUSES in the gateway. A
   * filter matching only `solved` would leave older rows invisible, which is
   * the silent empty-result shape this codebase keeps producing.
   */
  const ASSIGNED_UNASSIGNED_OR_SOLVED = {
    _or: [...ASSIGNED_OR_UNASSIGNED._or, { status: { _in: ['solved', 'resolved', 'closed'] } }],
  };
  /* Messages follow their conversation, closed ones included: a history you
     can list but not open is not history. */
  const MESSAGE_OF_VISIBLE_CONVERSATION = { conversation: ASSIGNED_UNASSIGNED_OR_SOLVED };
  const SELF_RECIPIENT = { recipient: { _eq: '$CURRENT_USER' } };
  /**
   * EVERYONE EDITS THEIR OWN PROFILE (notification preferences, language,
   * name) - never their role: the grant lists those four fields only. The
   * protected-role and role-fence wraps below SKIP this one grant (matched by
   * identity), because they are about the users you MANAGE. Wrapping it locked
   * WeCare Supervisors out of their own preferences once the fence stopped
   * them handing out their own role (staging, 26 Nov 2026).
   */
  const SELF_PROFILE = { id: { _eq: '$CURRENT_USER' } };
  const OWN_TICKET = { assigned_agent: { _eq: '$CURRENT_USER' } };

  /* What an agent may change on their own PENDING coupon request - the same
     list as the agent portal's PendingCouponPatch. */
  const PENDING_COUPON_EDIT_FIELDS = [
    'title',
    'coupon_code',
    'issuing_side',
    'delivery_type',
    'coupon_type',
    'discount_category',
    'valid_from',
    'valid_to',
    'coupon_value',
    'coupon_percent',
    'max_discount',
    'usage_limit',
    'total_discount_limit',
    'reason',
    'item_name',
    'item_sku',
    'no_other_discounts',
    'delivery_excluded',
    'delivery_excluded_reason',
  ];

  const TICKET_FIELDS_AGENT_WRITABLE = [
    'subject',
    'description',
    'status',
    'priority',
    'first_responded_at',
    'resolved_at',
    'closed_at',
    'assigned_agent',
    'assigned_team',
    'store',
    'complaint_date',
    'complaint_type',
    'service_type',
    'complaint_source',
    'communication_method',
    'response_desc',
    'compensation',
  ];
  const COUPON_FIELDS = ['coupon_code', 'coupon_value', 'coupon_percent', 'compensation'];
  /*
   * A chat's columns, split by who may change them (owner, 2026-10-06): closing
   * and assigning became their own permissions, so the agent's general update
   * may no longer touch them. These are every column the portals write — the
   * order stamp and the priority; status/solved_at and the two assignee
   * columns now come with close_chats and assign_chats.
   */
  const CONVERSATION_FIELDS_BASE = [
    'priority',
    'last_order_id',
    'last_order_snapshot',
    'last_order_at',
  ];
  const CONVERSATION_FIELDS_CLOSE = ['status', 'solved_at'];
  const CONVERSATION_FIELDS_ASSIGN = ['assigned_agent', 'assigned_team'];
  const ORG_NOTIFICATION_DEFAULTS = { key: { _eq: 'notification_defaults' } };
  /** What the author of a marketing coupon may write (owner, 2026-11-02). */
  const MARKETING_COUPON_AUTHOR_FIELDS = [
    'code',
    'title',
    'description',
    'discount_category',
    'coupon_value',
    'coupon_percent',
    'max_discount',
    'order_minimum',
    'valid_from',
    'valid_to',
    'total_uses',
    'uses_per_customer',
    'delivery_type',
    'yiji_brand_id',
    'brand_name',
    'no_other_discounts',
    'status',
    'submitted_at',
    'audience',
    'recipient_count',
    'campaign',
  ];
  /** What the Campaigns page writes on a campaign; the engine's columns are not among them. */
  const MARKETING_CAMPAIGN_PAGE_FIELDS = [
    'name',
    'goal',
    'start_date',
    'end_date',
    'budget',
    'status',
  ];
  /** A bulk list may change only while its coupon is still its author's draft. */
  const OWN_DRAFT_LIST = {
    _and: [
      { coupon: { user_created: { _eq: '$CURRENT_USER' } } },
      { coupon: { status: { _in: ['draft', 'rejected'] } } },
    ],
  };
  /** Mirrors RULE_COUPON_LIMIT_SETTING_KEY in packages/shared-types. */
  const RULE_COUPON_LIMIT_SETTING = { key: { _eq: 'compensation_rules_customer_limit' } };

  /* ── the Administrator's fine-grained permissions ─────────────────────── */

  /*
   * MIRROR of OWNER_PRIVILEGES / OWNER_PRIVILEGE_DEFAULTS in
   * packages/shared-types/src/privileges.ts — a bare hook cannot import it.
   * `privileges-mirror.test.ts` fails if the two disagree.
   *
   * A key nobody has stored takes its DEFAULT: what the role could do before
   * the key existed. So the rows below grant exactly what they granted before,
   * until the owner flips a switch.
   */
  const nameIn =
    (...names) =>
    (_p, role) =>
      names.includes(role);
  const holds = (key) => (p) => p[key] === true;
  const never = () => false;
  const OWNER_PRIVILEGE_DEFAULTS = {
    start_chats: nameIn(
      'administrator',
      'admin',
      'agent',
      'wecare agent',
      'wecare supervisor',
      'wecare admin',
    ),
    // edit_all_tickets carried the whole conversation update before 2026-10-06.
    assign_chats: (p) => p.use_chat === true || p.edit_all_tickets === true,
    close_chats: (p) => p.use_chat === true || p.edit_all_tickets === true,
    bulk_edit_chats: holds('use_chat'),
    delete_chats: never,
    edit_own_messages: holds('use_chat'),
    receive_chats: nameIn('wecare agent', 'wecare supervisor'),
    can_be_assigned: (_p, role) => role !== 'administrator',
    mark_busy: nameIn('wecare agent', 'wecare supervisor', 'wecare admin'),
    /* Owner, 2 Dec 2026: supervisors find, check and close any chat. */
    search_all_chats: nameIn('administrator', 'wecare supervisor', 'wecare admin'),
    no_agents_alert: nameIn('wecare supervisor', 'wecare admin', 'administrator'),
    view_contacts: holds('use_chat'),
    create_contacts: holds('use_chat'),
    edit_contacts: holds('use_chat'),
    export_contacts: holds('use_chat'),
    view_ticket_history: nameIn('administrator', 'admin', 'wecare admin', 'wecare supervisor'),
    export_ticket_excel: nameIn('administrator', 'admin'),
    work_late_orders: holds('create_tickets'),
    view_late_orders_report: (p) => p.view_all_tickets === true && p.view_all_chats === true,
    export_late_orders: nameIn('wecare admin', 'wecare supervisor'),
    view_order_details: (_p, role) => role.startsWith('wecare'),
    /* Owner, 26 Nov 2026: "open for administrator, wecare agent/admin/supervisor". */
    send_branch_messages: nameIn(
      'administrator',
      'wecare agent',
      'wecare supervisor',
      'wecare admin',
    ),
    request_coupons: holds('create_tickets'),
    view_coupon_spend: nameIn('administrator', 'wecare admin', 'wecare supervisor'),
    view_compensation_reports: holds('approve_coupons'),
    delete_compensation: never,
    manage_ticket_compensation: holds('approve_coupons'),
    /* Owner, 2026-11-12: back, made safe (edit in place). */
    edit_approved_coupons: nameIn('wecare supervisor', 'wecare admin', 'administrator'),
    manage_compensation_rules: nameIn('administrator', 'wecare admin'),
    /* Yiji v2 compensation cases (owner, 18 Nov 2026): agents log,
       the WeCare Supervisor / WeCare Admin approve, the Administrator always. */
    log_compensation_cases: nameIn(
      'wecare agent',
      'wecare supervisor',
      'wecare admin',
      'administrator',
    ),
    approve_compensation_cases: nameIn('wecare supervisor', 'wecare admin', 'administrator'),
    view_agent_dashboard: (p) => p.view_dashboard === true && p.view_all_chats === true,
    view_agent_reports: holds('view_all_chats'),
    view_sla_report: (p) => p.view_all_tickets === true && p.view_all_chats === true,
    view_chat_status_report: holds('view_agent_reports'),
    view_busy_report: holds('view_agent_reports'),
    /* Agent KPI -> Branch notifications (owner, 26 Nov 2026). */
    view_branch_notifications_report: holds('view_agent_reports'),
    view_chat_breakdown: holds('view_agent_reports'),
    view_own_performance: holds('use_chat'),
    view_preferences: () => true,
    view_data_warnings: () => true,
    view_coupon_queue: holds('request_coupons'),
    view_coupon_approvals: holds('approve_coupons'),
    delete_users: nameIn('administrator', 'wecare admin'),
    delete_restaurants: holds('manage_restaurants'),
    manage_stores: never,
    manage_teams: holds('manage_users'),
    edit_yiji_branch_id: never,
    manage_store_notifications: holds('manage_restaurants'),
    manage_notification_defaults: never,
    use_marketing_portal: never,
    manage_marketing: never,
    approve_marketing: never,
  };
  const OWNER_PRIVILEGES = Object.keys(OWNER_PRIVILEGE_DEFAULTS);
  /** Mirrors REPORT_ACCESS_PRIVILEGES in packages/shared-types. */
  const REPORT_ACCESS = [
    'view_agent_dashboard',
    'view_ops_dashboard',
    'view_agent_reports',
    'view_sla_report',
    'view_late_orders_report',
  ];
  const isOwnerPrivilege = (k) => Object.prototype.hasOwnProperty.call(OWNER_PRIVILEGE_DEFAULTS, k);
  /**
   * MIRROR of ADMINISTRATOR_ONLY_PRIVILEGES in packages/shared-types (owner,
   * 2026-11-15): the major shared switches only the Administrator may set.
   * A non-Administrator's save never changes them - whatever it sends for
   * these keys is dropped and the stored values are carried over - after a
   * WeCare Admin switched "view all chats" on for every agent on 2026-10-08.
   */
  const ADMINISTRATOR_ONLY_PRIVILEGES = [
    'view_all_chats',
    'view_all_tickets',
    'edit_all_tickets',
    'delete_tickets',
    'approve_coupons',
    'manage_roles',
    'manage_users',
    'import_data',
    'manage_backup',
    'use_directus_app',
  ];
  const isAdministratorOnlyPrivilege = (k) => ADMINISTRATOR_ONLY_PRIVILEGES.includes(k);
  /** A key only the Administrator may set: the owner's fine-grained ones and the major shared ones. */
  const isProtectedPrivilege = (k) => isOwnerPrivilege(k) || isAdministratorOnlyPrivilege(k);

  function effectivePrivileges(stored, roleName) {
    const p = { ...(stored ?? {}) };
    const role = String(roleName ?? '')
      .trim()
      .toLowerCase();
    // Mirrors packages/shared-types: the Operations board's old fallback.
    if (typeof p.view_ops_dashboard !== 'boolean') {
      p.view_ops_dashboard = p.view_dashboard === true && p.view_all_chats !== true;
    }
    for (const key of OWNER_PRIVILEGES) {
      if (typeof p[key] !== 'boolean') p[key] = OWNER_PRIVILEGE_DEFAULTS[key](p, role);
    }
    return p;
  }
  /** The join keys to outside systems, and the vendor: `edit_yiji_branch_id`. */
  const STORE_INTEGRATION_FIELDS = ['yiji_restaurant_id', 'sarapos_outlet_id', 'vendor'];
  const STORE_FIELDS_NO_YIJI_ID = [
    'code',
    'name',
    'city',
    'area_manager',
    'chain_manager',
    'brand',
    'status',
  ];

  /* ── grant helpers ────────────────────────────────────────────────────── */

  // filter {} = unrestricted; fields null = all fields.
  const g = (collection, actionName, filterObj = {}, fields = null, validation = null) => ({
    collection,
    action: actionName,
    filter: filterObj,
    fields,
    validation,
  });
  const crud = (c) => ['create', 'read', 'update', 'delete'].map((a) => g(c, a));
  const readOnly = (c) => [g(c, 'read')];

  /**
   * VENDORS ARE THE ADMINISTRATOR'S (MV-5, EMA-74) — mirrors
   * `VENDOR_PUBLIC_FIELDS` in directus/bootstrap/src/roles.ts.
   *
   * A custom role READS a vendor's display fields only (which vendor a chat
   * belongs to) and can never WRITE one: no CATALOG block names `vendors`, so
   * no tick on the Roles page can grant it. The integration settings stay
   * readable by admin_access alone.
   */
  const VENDOR_PUBLIC_FIELDS = ['id', 'name', 'logo', 'colors', 'status', 'yiji_vendor_id'];

  /** What EVERY app role gets: the reads the portal shell cannot render without. */
  const BASELINE = [
    g('vendors', 'read', {}, VENDOR_PUBLIC_FIELDS),
    ...readOnly('teams'),
    ...readOnly('brands'),
    ...readOnly('stores'),
    ...readOnly('directus_users'),
    ...readOnly('option_lists'),
    ...readOnly('app_settings'),
    // Its OWN privileges, so the portal can decide what to offer this person.
    // Without this a scoped role signs in, reads nothing back, and is handed
    // either an empty portal or — worse — the whole nav, because "no privileges
    // found" and "no privileges granted" look identical from the client.
    ...readOnly('app_roles'),
    ...readOnly('quick_replies'),
    ...readOnly('routing_events'),
    ...readOnly('directus_files'),
    // Reads the code-defined Agent role always had. Without them a materialized
    // agent role renders a ticket with no deadline and a form with no custom
    // fields — not a 403 anyone reports, just a quieter screen.
    ...readOnly('sla_policies'),
    ...readOnly('custom_fields'),
    ...readOnly('store_notify_rules'),
    ...readOnly('automation_rules'),
    /* The compensation rules (owner, 2026-10-27): every role that raises a
       ticket reads them so the coupon section can be PRE-FILLED. Editing is
       manage_compensation_rules below. */
    ...readOnly('compensation_rules'),
    g('notifications', 'read', SELF_RECIPIENT),
    g('notifications', 'update', SELF_RECIPIENT),
    g('directus_users', 'update', SELF_PROFILE, [
      'notification_preferences',
      'locale',
      'first_name',
      'last_name',
    ]),
    g('directus_activity', 'read', { collection: { _eq: 'tickets' } }),
    g('directus_revisions', 'read', { collection: { _eq: 'tickets' } }),
  ];

  /**
   * THE CATALOG. Key = what the Roles page shows a checkbox for; value = the
   * permission blocks that tick grants. Anything not in here cannot be granted
   * through a row, full stop.
   */
  const CATALOG = {
    use_chat: [
      g('conversations', 'create'),
      g('conversations', 'read', ASSIGNED_UNASSIGNED_OR_SOLVED),
      /*
       * UPDATE IS UNSCOPED; READ IS NOT (owner, 2026-09-30).
       *
       * An agent could OPEN a colleague's chat and then not close it. The chat
       * is auto-claimed by whoever replies FIRST, so two agents working at once
       * routinely leaves one holding a thread the other has to finish — and the
       * refusal carried no reason, so it read as a broken button. This is the
       * same fault that blocked supervisors, one tier down.
       *
       * THE READ STAYS SCOPED, and that is what keeps this narrow: an agent
       * still only sees their own chats and unassigned ones, so "any chat" in
       * practice means "any chat they could already open". Widening
       * ASSIGNED_OR_UNASSIGNED itself would have handed them everyone's history,
       * which is a different and much larger change.
       */
      /*
       * AND IT STAYS UNSCOPED THROUGH THE 2026-10-04 WIDENING, deliberately.
       *
       * The reasoning just above depended on the READ being scoped, so opening
       * CLOSED chats to every agent does change what this reaches: every agent
       * can now update any closed conversation.
       *
       * That was raised with the owner and is the ANSWER THEY GAVE: a closed
       * chat opened to all agents must come with "open, send message and all
       * functionalities" — not a read-only archive. `messages.create` is
       * already unscoped, so replying worked either way; scoping this would
       * have left a visible chat whose buttons 403 for no stated reason, the
       * same fault that blocked supervisors.
       *
       * The LIVE scope is untouched: a colleague's OPEN chat is still
       * unreadable, so it cannot be updated either — the read is the gate.
       */
      /* …and since 2026-10-06 only the columns that are not closing or
         assigning a chat, which are close_chats / assign_chats now (still
         unscoped; still gated by the read). */
      g('conversations', 'update', {}, CONVERSATION_FIELDS_BASE),
      g('messages', 'create'),
      g('messages', 'read', MESSAGE_OF_VISIBLE_CONVERSATION),
      /*
       * CREATE, and it was the missing one (owner-approved, 2026-09-29).
       *
       * A WeCare Agent could read and edit a contact but not make one, so the
       * Add-ticket page's "Add <number> as a new customer" button — the whole
       * point of which is the customer we have NOT met, reaching us from another
       * channel — failed with a 403 for exactly the role that uses it most.
       *
       * It read as intermittent because every OTHER role that raises tickets
       * (WeCare Supervisor, WeCare Admin, Department Manager) already had
       * create, so the same button worked for whoever tested it. And the UI
       * catches any failure as "Could not add the customer. Please try again",
       * so an agent retrying failed forever with no hint it was a permission.
       *
       * It belongs to `use_chat` rather than a privilege of its own: creating
       * the contact is not a separate act, it is how a conversation or a ticket
       * with a stranger begins, and every holder of `use_chat` already has
       * `contacts.update` — which is the more dangerous of the two, since it can
       * rewrite somebody who exists.
       */
      /* Creating and editing a customer moved to create_contacts and
         edit_contacts (owner, 2026-10-06); both default to use_chat, so every
         holder keeps them until the owner says otherwise. */
      g('contacts', 'read'),
      g('tags', 'create'),
      g('tags', 'read'),
      g('tags', 'update'),
      g('tags', 'delete'),
      ...crud('conversations_tags'),
      g('messages_files', 'create'),
      g('messages_files', 'read'),
      g('directus_files', 'create'),
      g('csat_responses', 'read'),
      g('custom_field_values', 'create'),
      g('custom_field_values', 'read'),
      g('custom_field_values', 'update'),
      g('contacts_tags', 'read'),
      g('store_notifications', 'create'),
    ],
    view_all_chats: [
      // Wide reads deliberately override the scoped ones from use_chat.
      g('conversations', 'read'),
      g('messages', 'read'),
    ],
    /*
     * `late_order_decisions` rides with the ticket privileges.
     *
     * It was in NO catalog block at all, so no app role could ever reach it —
     * only the legacy `Agent policy` / `Admin policy` carried grants, and every
     * real person is on a WeCare role. So the agent portal's Ignore button
     * answered 403 ("could not save") and the admin portal's Late orders report
     * showed an error, while the drift guard stayed green because it only
     * asserted the two legacy roles (owner, 2026-09-27).
     *
     * Recording a decision is queue work, so it follows the ticket privileges
     * rather than earning one of its own: whoever may work tickets may say what
     * happened to a late order, and whoever may see every ticket may read the
     * report built from those decisions.
     */
    view_tickets: [
      g('tickets', 'read', OWN_TICKET),
      g('ticket_events', 'read'),
      g('tickets_files', 'read'),
      ...readOnly('late_order_decisions'),
    ],
    view_all_tickets: [
      g('tickets', 'read'),
      g('ticket_events', 'read'),
      g('tickets_files', 'read'),
      ...readOnly('late_order_decisions'),
      /* NO coupon read here (owner, 2026-11-12): "apply the ticket role, dont
         give the coupon role". Coupon data comes only with a coupon privilege;
         the ticket breakdown hides it for a role without one. */
    ],
    create_tickets: [
      g('tickets', 'create'),
      // Deciding a late order (create/update on late_order_decisions) and
      // requesting a coupon (coupon_approvals.create) were here; since
      // 2026-10-06 they are work_late_orders and request_coupons, which
      // default to this privilege.
      g('ticket_events', 'create'),
      g('tickets_files', 'create'),
      g('tickets_files', 'read'),
      g('tickets_files', 'delete'),
      g('directus_files', 'create'),
      // Reads are queue-wide: compensation is worked as a shared pool, so
      // every agent sees every request (one source of truth).
      g('coupon_approvals', 'read'),
    ],
    edit_tickets: [
      g('tickets', 'update', OWN_TICKET, TICKET_FIELDS_AGENT_WRITABLE),
      g('ticket_events', 'create'),
    ],
    edit_all_tickets: [
      g('tickets', 'update', {}, TICKET_FIELDS_AGENT_WRITABLE),
      g('ticket_events', 'create'),
      /*
       * AND ANY CHAT, NOT ONLY ANY TICKET (owner, 2026-09-30).
       *
       * A supervisor could OPEN every conversation (`view_all_chats` grants a
       * wide read) and then not close one: `use_chat`'s update is scoped to
       * mine-or-unassigned, and a chat is auto-claimed by whoever replies
       * first. So Mohamed - a WeCare Supervisor - solved the ticket, pressed
       * Close this chat and was refused, while the owner could do it because
       * `Admin policy` is unscoped. Read everything, change nothing is not a
       * supervisor.
       *
       * It rides with `edit_all_tickets` rather than `view_all_chats` because
       * that privilege already means "act on work that is not yours", and
       * `view_all_chats` is held by VIEWER - who must keep reading without
       * gaining the ability to close other people's chats.
       *
       * Unscoped `{}` deliberately: the whole point is a chat somebody else
       * owns. The narrower grant from `use_chat` stays; Directus ORs them, so
       * an agent is unaffected.
       */
      /* The general columns only; closing and assigning a chat are their own
         permissions since 2026-10-06 (both unscoped, like this). */
      g('conversations', 'update', {}, CONVERSATION_FIELDS_BASE),
    ],
    delete_tickets: [g('tickets', 'delete')],
    approve_coupons: [
      g('coupon_approvals', 'read'),
      g('coupon_approvals', 'update'),
      // Approving WRITES the coupon onto the ticket — the only path that may
      // touch these columns. The agent-writable field list excludes them.
      g('tickets', 'update', {}, COUPON_FIELDS),
    ],
    view_dashboard: [
      // Dashboards aggregate over everything, so this is read-wide by nature —
      // the same trade the ops portal's Viewer role makes.
      g('tickets', 'read'),
      g('conversations', 'read'),
      g('messages', 'read'),
      g('contacts', 'read'),
      g('csat_responses', 'read'),
      g('ticket_events', 'read'),
    ],
    export_data: [], // UI gate only: you can export whatever you can already read.
    import_data: [
      g('tickets', 'create'),
      g('ticket_events', 'create'),
      g('contacts', 'create'),
      g('contacts', 'read'),
      g('contacts', 'update'),
    ],
    /*
     * The dropdown lists, the app settings — and the inbox's ready replies.
     *
     * `quick_replies` was in BASELINE as readOnly and NOWHERE else, so no
     * privilege could ever grant a write to it: every role could see the ready
     * replies and none could change one. The admin portal offered the editor
     * anyway, so the page rendered its buttons and every save came back
     * "Couldn't save your change".
     *
     * It was granted by hand twice, and both times the next save of any role
     * re-materialized that role's policy from this CATALOG and reset the
     * collection to read-only — the grant looked applied and then quietly
     * vanished. A permission the product needs has to be declared HERE or it
     * does not survive (owner, 2026-09-24).
     *
     * Same privilege as the dropdown values because it is the same job, done
     * from the same page, by the same person.
     */
    manage_lists: [...crud('option_lists'), ...crud('app_settings'), ...crud('quick_replies')],
    manage_restaurants: [
      g('brands', 'create'),
      g('brands', 'read'),
      g('brands', 'update'),
      g('stores', 'read'),
      g('stores', 'create', {}, STORE_FIELDS_NO_YIJI_ID),
      g('stores', 'update', {}, STORE_FIELDS_NO_YIJI_ID),
    ],
    // Delete is delete_users since 2026-10-06 — the Users page only ever
    // offered it to the Administrator and WeCare Admin, and that is its default.
    manage_users: ['create', 'read', 'update'].map((a) => g('directus_users', a)),
    // UI gate: the Operations tab of the dashboard. Its reads arrive with
    // view_dashboard / view_all_tickets.
    view_ops_dashboard: [],
    schedule_reports: [...crud('reports')],
    manage_sla: [...crud('sla_policies')],
    // The Roles editor. Reads directus_roles so the page can show which
    // Directus role a row materialized to. What a holder may GRANT is capped
    // by enforceCeiling below, not by this block.
    manage_roles: [...crud('app_roles'), ...readOnly('directus_roles')],
    // UI gate: the self-serve JSON backup reads through the other privileges.
    manage_backup: [],
    /*
     * The Directus admin app, for a manager who works the data directly.
     *
     * app_access is already on every materialized policy, so signing in was
     * never the missing piece — these are the SCHEMA reads that make the app
     * legible: without them the collection list renders raw keys and the item
     * forms have no field labels.
     *
     * Deliberately absent: directus_permissions, directus_policies,
     * directus_roles, directus_settings. That is the line. A holder has the
     * run of the business data and still cannot re-draw who may see what,
     * because admin_access is not expressible here at all.
     */
    use_directus_app: [
      ...readOnly('directus_collections'),
      ...readOnly('directus_fields'),
      ...readOnly('directus_relations'),
      ...readOnly('directus_translations'),
      ...readOnly('directus_presets'),
    ],

    /* ── the Administrator's fine-grained permissions (owner, 2026-10-06) ──
       `[]` = decided by the portal or a service (the gateway, the workers),
       because the data it reads is already granted elsewhere. */
    start_chats: [], // the gateway's /chat/agent-initiate
    assign_chats: [g('conversations', 'update', {}, CONVERSATION_FIELDS_ASSIGN)],
    close_chats: [g('conversations', 'update', {}, CONVERSATION_FIELDS_CLOSE)],
    bulk_edit_chats: [],
    // Messages, files and tags cascade from the conversation row.
    delete_chats: [g('conversations', 'delete')],
    edit_own_messages: [], // the gateway's message edit/delete
    receive_chats: [], // the gateway's presence + the workers' routing
    can_be_assigned: [], // the routing ladder + the portal's assign picker
    /* Find, open and close ANY chat (owner, 2 Dec 2026): read and update every
       conversation and its messages. The inbox LIST still shows only the
       holder's own open chats; this is for search. */
    search_all_chats: [
      g('conversations', 'read'),
      g('conversations', 'update'),
      g('messages', 'read'),
      ...readOnly('contacts'),
    ],
    mark_busy: [], // the gateway's /jobs/busy
    no_agents_alert: [], // the workers' alert
    view_contacts: [],
    create_contacts: [g('contacts', 'create')],
    edit_contacts: [
      g('contacts', 'update'),
      g('contacts_tags', 'create'),
      g('contacts_tags', 'delete'),
    ],
    export_contacts: [],
    view_ticket_history: [],
    export_ticket_excel: [],
    /* Read too: the queue hides orders already handled, and a role holding
       ONLY this switch (the TV Screen display, owner 2026-10-11) had no other
       grant to read them through. */
    work_late_orders: [
      ...readOnly('late_order_decisions'),
      g('late_order_decisions', 'create'),
      g('late_order_decisions', 'update'),
    ],
    view_late_orders_report: [...readOnly('late_order_decisions')],
    export_late_orders: [],
    view_order_details: [],
    /* A custom message to a branch, no ticket (owner, 26 Nov 2026). Writing
       goes through the guard on store_notifications.items.create below; the
       sender reads back their OWN custom messages to see whether they went. */
    send_branch_messages: [
      g('store_notifications', 'create'),
      g('store_notifications', 'read', {
        _and: [{ user_created: { _eq: '$CURRENT_USER' } }, { kind: { _eq: 'custom' } }],
      }),
      ...readOnly('stores'),
      ...readOnly('quick_replies'),
    ],
    /* Owner, 2026-11-14: "if it is in the pending state, then the agent can also
       edit it". Their OWN request, while it is PENDING, the coupon terms only -
       never the status, the decision, the customer or the order. Once approved
       only Edit coupon (edit_approved_coupons) changes it. Completeness of every
       save is enforced by coupon-terms-guard. */
    request_coupons: [
      g('coupon_approvals', 'create'),
      g('coupon_approvals', 'read'),
      g(
        'coupon_approvals',
        'update',
        { _and: [{ status: { _eq: 'pending' } }, { requested_by: { _eq: '$CURRENT_USER' } }] },
        PENDING_COUPON_EDIT_FIELDS,
      ),
    ],
    view_coupon_spend: [],
    view_compensation_reports: [g('coupon_approvals', 'read')],
    delete_compensation: [g('coupon_approvals', 'delete')],
    /* EMA-80: "Assign a coupon" raises a request like request_coupons does.
       REMOVING one goes through the gateway's /jobs/coupon-remove and the
       workers (service token) - no direct update grant on the approval. */
    manage_ticket_compensation: [g('coupon_approvals', 'create'), g('coupon_approvals', 'read')],
    /* Owner, 2026-10-27: editing an APPROVED coupon creates its replacement
       (create) and, if the hand-off to the workers fails, marks that
       replacement abandoned (update). Taking the old one off the customer's
       Yiji app is the workers' job (service token) via the gateway's
       /jobs/coupon-replace. */
    edit_approved_coupons: [
      g('coupon_approvals', 'create'),
      g('coupon_approvals', 'read'),
      g('coupon_approvals', 'update'),
    ],
    /* The Compensation rules page (owner, 2026-10-27): the rules, plus the ONE
       app_settings row holding the optional per-customer limit. */
    manage_compensation_rules: [
      ...crud('compensation_rules'),
      g('app_settings', 'create', {}, null, RULE_COUPON_LIMIT_SETTING),
      g('app_settings', 'update', RULE_COUPON_LIMIT_SETTING),
    ],
    /* Yiji v2 compensation cases (owner, 18 Nov 2026). Read only: every
       action (approve, reject, photos, camera check, log a complaint) goes
       through the AI gateway, which checks this switch from the caller's own
       session and calls V2 itself; the case rows are written by the gateway
       and the workers (service tokens), never by a person in Directus. */
    approve_compensation_cases: [...readOnly('compensation_cases')],
    /* Logging a V2 complaint goes through the AI gateway too (it checks this
       switch from the caller's session); the panel reads the ticket's cases
       through the gateway, so no Directus grant is needed. */
    log_compensation_cases: [],
    view_agent_dashboard: [], // UI gate; its reads come with REPORT_ACCESS below
    view_agent_reports: [],
    view_sla_report: [],
    view_chat_status_report: [],
    view_busy_report: [],
    /* Agent KPI -> Branch notifications (owner, 26 Nov 2026): every
       notification and custom message to a branch, READ ONLY - the report
       never changes what was sent. */
    view_branch_notifications_report: [...readOnly('store_notifications'), ...readOnly('stores')],
    view_chat_breakdown: [],
    view_own_performance: [],
    view_preferences: [],
    view_data_warnings: [],
    // Read-only views of the coupon queue (owner, 2026-10-15).
    view_coupon_queue: [g('coupon_approvals', 'read')],
    view_coupon_approvals: [g('coupon_approvals', 'read')],
    delete_users: [g('directus_users', 'delete')],
    // Split from manage_restaurants (owner, 2026-10-15): the CEO manages
    // restaurants without Delete.
    delete_restaurants: [g('brands', 'delete'), g('stores', 'delete')],
    // Stores without brands (owner, 2026-12-08: the WeCare Supervisor reads,
    // adds and edits restaurants, never deletes them and never touches a
    // brand). Brands stay readable for everyone through BASELINE - a store
    // shows its brand and the form picks an existing one.
    manage_stores: [
      g('stores', 'read'),
      g('stores', 'create', {}, STORE_FIELDS_NO_YIJI_ID),
      g('stores', 'update', {}, STORE_FIELDS_NO_YIJI_ID),
    ],
    manage_teams: [...crud('teams')],
    // The SaraPOS outlet id rides on the same switch: both are join keys to an
    // outside system, and a wrong one silently misroutes rather than errors.
    // And the store's vendor, on create as well as edit (owner, 15 Dec 2026:
    // the WeCare Supervisor adds a branch with its Yiji id, SaraPOS id and
    // vendor). A store saved without a vendor still gets Yiji by default.
    edit_yiji_branch_id: [
      g('stores', 'create', {}, STORE_INTEGRATION_FIELDS),
      g('stores', 'update', {}, STORE_INTEGRATION_FIELDS),
    ],
    manage_store_notifications: [...crud('store_notify_rules')],
    manage_notification_defaults: [
      g('app_settings', 'create', {}, null, ORG_NOTIFICATION_DEFAULTS),
      g('app_settings', 'update', ORG_NOTIFICATION_DEFAULTS),
    ],
    /* ── the Marketing portal (owner, 2026-11-02) ──────────────────────────
       The activity log is read by anyone who can open the portal and written
       by those who prepare work. Approving adds nothing here yet: it acts on
       marketing work items, which arrive with the coupons step. */
    use_marketing_portal: [
      ...readOnly('marketing_activity'),
      ...readOnly('marketing_coupons'),
      ...readOnly('marketing_coupon_recipients'),
      ...readOnly('marketing_campaigns'),
      /* The Marketing engine's own collections (owner, 2026-11-16): read
         here, written only by the AI gateway's engine, which checks
         manage_marketing / approve_marketing and four eyes itself. */
      ...readOnly('marketing_studies'),
      ...readOnly('marketing_gift_card_products'),
      ...readOnly('marketing_earning_rules'),
    ],
    /* The author: creates a draft or submits it, and changes only their OWN
       coupon while it is a draft or was rejected. Never the decision fields,
       never what Yiji answered. */
    manage_marketing: [
      g('marketing_activity', 'create'),
      g('marketing_coupons', 'create', {}, MARKETING_COUPON_AUTHOR_FIELDS, {
        status: { _in: ['draft', 'pending'] },
      }),
      g(
        'marketing_coupons',
        'update',
        {
          _and: [
            { user_created: { _eq: '$CURRENT_USER' } },
            { status: { _in: ['draft', 'rejected'] } },
          ],
        },
        MARKETING_COUPON_AUTHOR_FIELDS,
        { status: { _in: ['draft', 'pending', 'cancelled'] } },
      ),
      // The list: added and removed only on the author's own draft, and only
      // ever as `queued` - what happened is the sender's to record.
      g('marketing_coupon_recipients', 'create', {}, ['coupon', 'phone', 'status'], {
        status: { _eq: 'queued' },
      }),
      g('marketing_coupon_recipients', 'delete', OWN_DRAFT_LIST),
      // Campaigns are the team's: anyone who prepares work may plan and
      // archive one. No delete - a campaign's history stays.
      /* The Campaigns page's own columns only (owner, 2026-11-16): an engine
         campaign's status, approval and form are the engine's to change, so
         writing them here would step around four eyes. */
      g('marketing_campaigns', 'create', {}, MARKETING_CAMPAIGN_PAGE_FIELDS),
      g('marketing_campaigns', 'update', {}, MARKETING_CAMPAIGN_PAGE_FIELDS),
    ],
    /* The manager: decides a SUBMITTED coupon somebody ELSE wrote. Four eyes
       by construction - nobody approves their own. */
    approve_marketing: [
      g('marketing_activity', 'create'),
      g(
        'marketing_coupons',
        'update',
        {
          _and: [{ status: { _eq: 'pending' } }, { user_created: { _neq: '$CURRENT_USER' } }],
        },
        ['status', 'decision_note', 'decided_at', 'decided_by'],
        { status: { _in: ['approved', 'rejected'] } },
      ),
    ],
  };

  const RESERVED = new Set(['administrator', 'admin', 'agent']);
  const isReserved = (name) =>
    RESERVED.has(
      String(name ?? '')
        .trim()
        .toLowerCase(),
    ) ||
    String(name ?? '')
      .trim()
      .toLowerCase()
      .startsWith('svc-');

  /* ── grant merging ────────────────────────────────────────────────────── */

  const isWide = (f) => !f || Object.keys(f).length === 0;

  /**
   * Grants are emitted as SEPARATE permission rows, never merged.
   *
   * Directus permissions are additive: an action on an item is allowed by the
   * union of the rows whose filters match it, and the writable fields are the
   * union of THOSE rows' fields. That is exactly the semantics the privilege
   * matrix promises — and it is not reproducible in one row. The first version
   * of this file merged rows (widest filter + union of fields), which turned
   * edit_tickets (own tickets, most fields) + approve_coupons (any ticket,
   * coupon fields) into "any ticket, most fields": a silent over-grant the
   * moment two privileges touched the same action. Rows stay separate so a
   * scope can never widen a neighbouring grant's fields.
   *
   * Only EXACT duplicates are dropped (several privileges legitimately repeat
   * the same read), purely to keep the permission table readable.
   */
  /**
   * Roles nobody may hand out or take over through manage_users.
   *
   * `manage_users` used to be plain CRUD on directus_users, which meant anyone
   * holding it could PATCH another user's `role` to Administrator — or their
   * own — and become the owner. The fence: a role whose policy carries
   * admin_access, and every service account role, is excluded both as a
   * VALUE (validation: you cannot set it) and as a TARGET (filter: you cannot
   * edit or delete a user who already holds it). Read at sync time so it
   * follows whatever the roles currently are.
   */
  /**
   * WHICH ROLES A USER MANAGER MAY HAND OUT (owner, 18 Nov 2026) - mirrors
   * ROLE_ASSIGNABLE_ROLES in packages/shared-types/src/role-assignment.ts
   * (role-assignment.test.ts fails if they drift). Only a role that manages
   * users WITHOUT managing roles is fenced; one not listed here may assign
   * only its own role (what its Users page could always offer).
   */
  const ROLE_ASSIGNABLE_ROLES = {
    /* WeCare Agent ONLY (owner, 26 Nov 2026) - giving the Supervisor role is
       WeCare Admin's and the Administrator's. */
    'wecare supervisor': ['wecare agent'],
  };

  /** Role ids `row` may assign, or null when it is not fenced. */
  async function assignableRoleIds(row, effective) {
    if (effective?.manage_users !== true || effective?.manage_roles === true) return null;
    const own = String(row?.name ?? '')
      .trim()
      .toLowerCase();
    const names = ROLE_ASSIGNABLE_ROLES[own] ?? (own ? [own] : []);
    if (names.length === 0) return [];
    return database('directus_roles')
      .whereRaw(`LOWER(name) IN (${names.map(() => '?').join(',')})`, names)
      .pluck('id');
  }

  async function protectedRoleIds() {
    const admin = await database('directus_roles as r')
      .join('directus_access as a', 'a.role', 'r.id')
      .join('directus_policies as p', 'p.id', 'a.policy')
      .where('p.admin_access', true)
      .distinct('r.id')
      .pluck('r.id');
    const svc = await database('directus_roles').whereRaw("LOWER(name) LIKE 'svc-%'").pluck('id');
    return Array.from(new Set([...admin, ...svc]));
  }

  function buildGrants(
    privileges,
    brandIds,
    storeIds,
    protectedRoles = [],
    assignableRoles = null,
  ) {
    const grants = [];
    const seen = new Set();
    const add = (grant) => {
      const sig = JSON.stringify([grant.collection, grant.action, grant.filter, grant.fields]);
      if (seen.has(sig)) return;
      seen.add(sig);
      // Clone so the brand wrap below never mutates the shared CATALOG blocks.
      grants.push({ ...grant, filter: grant.filter });
    };
    BASELINE.forEach(add);
    /*
     * EVERY DASHBOARD AND REPORT LINE BRINGS THE DATA IT IS BUILT FROM (owner,
     * 2026-10-12). Those reads used to come with `view_dashboard` alone - the
     * one line for everything. Now each dashboard and report is its own line,
     * so any of them grants the same reads.
     */
    if (REPORT_ACCESS.some((k) => privileges?.[k] === true)) CATALOG.view_dashboard.forEach(add);
    for (const [priv, on] of Object.entries(privileges ?? {})) {
      if (!on) continue;
      const blocks = CATALOG[priv];
      if (!blocks) {
        warn(`unknown privilege '${priv}' ignored`);
        continue;
      }
      blocks.forEach(add);
    }

    if (protectedRoles.length > 0) {
      const notProtected = { role: { _nin: protectedRoles } };
      for (const grant of grants) {
        if (grant.collection !== 'directus_users' || grant.filter === SELF_PROFILE) continue;
        if (grant.action === 'create' || grant.action === 'update') {
          grant.validation = notProtected;
        }
        if (grant.action === 'update' || grant.action === 'delete') {
          grant.filter = isWide(grant.filter)
            ? notProtected
            : { _and: [grant.filter, notProtected] };
        }
      }
    }

    /*
     * THE ROLE FENCE (owner, 18 Nov 2026): a role that manages users without
     * managing roles may hand out, and touch users of, only the roles it may
     * assign (WeCare Supervisor -> WeCare Agent only, since 26 Nov). It can
     * READ those roles, so the Users page offers them. A payload that does not
     * set a role (a profile edit) still passes: `role _null` covers the
     * absent field.
     */
    if (Array.isArray(assignableRoles) && privileges?.manage_users === true) {
      const inSet = { role: { _in: assignableRoles } };
      const valid = { _or: [{ role: { _null: true } }, inSet] };
      for (const grant of grants) {
        if (grant.collection !== 'directus_users' || grant.filter === SELF_PROFILE) continue;
        if (grant.action === 'create' || grant.action === 'update') {
          grant.validation = grant.validation ? { _and: [grant.validation, valid] } : valid;
        }
        if (grant.action === 'update' || grant.action === 'delete') {
          grant.filter = isWide(grant.filter) ? inSet : { _and: [grant.filter, inSet] };
        }
      }
      add(g('directus_roles', 'read', { id: { _in: assignableRoles } }, ['id', 'name']));
    }

    /**
     * Brand restriction, applied AFTER the union so it cannot be widened away.
     * Tickets reach a brand through their store; a ticket with no store yet is
     * left visible — hiding every unattributed complaint from a brand
     * supervisor reads as data loss, and it exposes nothing brand-specific.
     * Conversations CANNOT be brand-scoped (no brand column) — the Roles page
     * says so next to the brand picker rather than pretending otherwise.
     */
    if (Array.isArray(brandIds) && brandIds.length > 0) {
      const brandWrap = {
        _or: [{ store: { brand: { _in: brandIds } } }, { store: { _null: true } }],
      };
      for (const grant of grants) {
        const collection = grant.collection;
        if (collection === 'tickets') {
          grant.filter = isWide(grant.filter) ? brandWrap : { _and: [grant.filter, brandWrap] };
        } else if (collection === 'stores' && grant.action === 'read') {
          grant.filter = { brand: { _in: brandIds } };
        } else if (collection === 'brands' && grant.action === 'read') {
          grant.filter = { id: { _in: brandIds } };
        }
      }
    }

    /**
     * Branch restriction — the same shape as the brand one, one level down,
     * and applied AFTER it so the two INTERSECT rather than compete: an area
     * manager fenced to a brand and to three of its branches sees those three,
     * not the brand.
     *
     * Unattributed tickets stay visible for the reason they do above: a
     * complaint that has not been pinned to a branch yet is nobody's secret,
     * and hiding it reads as data loss to the person expected to chase it.
     */
    if (Array.isArray(storeIds) && storeIds.length > 0) {
      const storeWrap = {
        _or: [{ store: { _in: storeIds } }, { store: { _null: true } }],
      };
      for (const grant of grants) {
        const collection = grant.collection;
        if (collection === 'tickets') {
          grant.filter = isWide(grant.filter) ? storeWrap : { _and: [grant.filter, storeWrap] };
        } else if (collection === 'stores' && grant.action === 'read') {
          const only = { id: { _in: storeIds } };
          grant.filter = isWide(grant.filter) ? only : { _and: [grant.filter, only] };
        }
      }
    }
    return grants;
  }

  /* ── row plumbing ─────────────────────────────────────────────────────── */

  /**
   * Sentinel for "a string was supplied that is not JSON at all".
   *
   * Returning null there would be indistinguishable from "absent", and the
   * validator treats absent as "nothing to check" — so a value like `"nope"`
   * sailed past validation and reached Postgres, which rejected it as invalid
   * json syntax and surfaced a raw SQL string as a 500. The validator now
   * refuses this sentinel with a 400 instead.
   */
  const UNPARSEABLE = Symbol('unparseable-json');

  const parseJson = (v) => {
    if (v == null) return null;
    if (typeof v === 'string') {
      try {
        return JSON.parse(v);
      } catch {
        return UNPARSEABLE;
      }
    }
    return v;
  };

  /** Stored rows are written by this hook, so an unparseable value there is a
   *  corrupt row rather than user input — treat it as absent. */
  const asStored = (v) => (v === UNPARSEABLE ? null : v);

  async function loadRow(id) {
    const row = await database('app_roles').where({ id }).first();
    if (!row) return null;
    return {
      ...row,
      privileges: asStored(parseJson(row.privileges)),
      brands: asStored(parseJson(row.brands)),
      stores: asStored(parseJson(row.stores)),
      builtin: row.builtin === true || row.builtin === 1,
    };
  }

  /*
   * ONE MATERIALIZE AT A TIME, PER ROLE.
   *
   * The sync below is delete-then-recreate. That is only correct if it never
   * overlaps with itself: two saves of the same role in quick succession each
   * read the "stale" set BEFORE the other has finished creating, so each
   * deletes an old batch and appends a new one. The role ends up holding the
   * rule several times over.
   *
   * Observed on production 2026-09-22: four rapid saves of Area Manager left
   * 116 permission rows where 29 were correct, including EIGHT `tickets.read`
   * rules. Directus permissions are additive, so the widest of the duplicates
   * wins and a role can quietly end up seeing more than its rule allows —
   * which is the dangerous half, worse than the clutter.
   *
   * Chained per rowId rather than globally, so saving two different roles at
   * once is still parallel. The entry is dropped once it settles, so the map
   * cannot grow without bound.
   */
  const inFlight = new Map();

  function materialize(rowId) {
    const prior = inFlight.get(rowId) ?? Promise.resolve();
    /* `.catch` so one failed save does not poison every later save of the same
       role — the chain continues, and the error still reaches the caller. */
    const next = prior.catch(() => {}).then(() => materializeNow(rowId));
    inFlight.set(rowId, next);
    void next.finally(() => {
      if (inFlight.get(rowId) === next) inFlight.delete(rowId);
    });
    return next;
  }

  async function materializeNow(rowId) {
    const row = await loadRow(rowId);
    if (!row) return;
    if (row.builtin) {
      log(`skip builtin row '${row.name}'`);
      return;
    }
    if (isReserved(row.name)) {
      warn(`refused reserved name '${row.name}'`);
      return;
    }

    const schema = await getSchema();
    const opts = { schema, accountability: null, knex: database };
    const rolesService = new RolesService(opts);
    const policiesService = new PoliciesService(opts);
    const permissionsService = new PermissionsService(opts);

    // Role: reuse the written-back id when it still exists, else find-or-create
    // by name so a re-seeded database converges instead of duplicating.
    let roleId = row.directus_role;
    if (roleId) {
      const exists = await database('directus_roles').where({ id: roleId }).first();
      if (!exists) roleId = null;
    }
    if (!roleId) {
      const byName = await database('directus_roles')
        .whereRaw('LOWER(name) = ?', [row.name.toLowerCase()])
        .first();
      roleId = byName
        ? byName.id
        : await rolesService.createOne({
            name: row.name,
            icon: 'verified_user',
            description: row.description ?? null,
          });
    } else if (row.name) {
      await rolesService.updateOne(roleId, {
        name: row.name,
        description: row.description ?? null,
      });
    }

    // Policy, same convergence rules.
    const policyName = `app-role: ${row.name}`;
    let policyId = row.directus_policy;
    if (policyId) {
      const exists = await database('directus_policies').where({ id: policyId }).first();
      if (!exists) policyId = null;
    }
    if (!policyId) {
      const byName = await database('directus_policies').where({ name: policyName }).first();
      policyId = byName
        ? byName.id
        : await policiesService.createOne({
            name: policyName,
            icon: 'badge',
            app_access: true,
            admin_access: false,
            description:
              'Materialized from app_roles — do not edit by hand; the next sync replaces it.',
          });
    } else {
      // The policy carries app_access and MUST NEVER carry admin_access; assert
      // it on every sync rather than trusting whatever it drifted to.
      await policiesService.updateOne(policyId, {
        name: policyName,
        app_access: true,
        admin_access: false,
      });
    }

    const link = await database('directus_access')
      .where({ role: roleId, policy: policyId })
      .first();
    if (!link) {
      const { randomUUID } = await import('node:crypto');
      await database('directus_access').insert({
        id: randomUUID(),
        role: roleId,
        policy: policyId,
        sort: 1,
      });
    }

    /*
     * Full replace, via the service so Directus's permission cache is flushed.
     *
     * This is also the SELF-HEAL for duplicates: every row on the policy goes,
     * whatever put it there, so a role that somehow accumulated the same rule
     * several times is back to one set after any save. Paired with the
     * per-role serialization above, which stops them accumulating at all.
     */
    /*
     * CREATE FIRST, DELETE LAST — and never both when nothing changed.
     *
     * This used to delete every row on the policy and then re-create the full
     * set. It emptied a live role on both environments: the delete of ~90 rows
     * logged its warning, the PATCH answered 200, and `createMany` never ran —
     * so the policy sat at ZERO permissions and no amount of re-saving
     * recovered it, because each retry deleted the (already empty) set and died
     * in the same place. Nothing was logged, because nothing threw: the request
     * had already returned and the work was torn down mid-function.
     *
     * A role with no permissions is the worst possible failure here — everyone
     * holding it loses the whole portal — so the write order now makes the
     * dangerous half last and skips it entirely when the policy already
     * matches. Inserting a duplicate is survivable (Directus permissions are
     * additive, and the sweep below removes it next time); deleting everything
     * is not (owner, 2026-09-24).
     */
    // EFFECTIVE, not stored: a fine-grained key nobody has set grants what its
    // default says, which is what the role could already do.
    const effective = effectivePrivileges(row.privileges, row.name);
    const grants = buildGrants(
      effective,
      row.brands,
      row.stores,
      await protectedRoleIds(),
      await assignableRoleIds(row, effective),
    );
    /*
     * A COLLECTION NEWER THAN THIS ENVIRONMENT'S SCHEMA is skipped, not
     * granted: `compensation_rules` (2026-10-27) reaches an environment by a
     * manual schema apply, and a permission on a collection that does not
     * exist yet must never be what makes a role save fail. Named, not
     * inferred - a schema-cache miss must not quietly drop real grants.
     */
    /* Grants on collections an environment may not have yet (the schema step
       runs separately): skipped until the collection exists, so a role save
       never fails on a missing collection (review 2026-11-16). */
    const NEWER_THAN_SCHEMA = [
      'compensation_rules',
      'marketing_studies',
      'marketing_gift_card_products',
      'marketing_earning_rules',
    ];
    const desired = grants
      .filter(
        (grant) =>
          !NEWER_THAN_SCHEMA.includes(grant.collection) ||
          !!schema?.collections?.[grant.collection],
      )
      .map((grant) => ({
        policy: policyId,
        collection: grant.collection,
        action: grant.action,
        permissions: grant.filter && Object.keys(grant.filter).length ? grant.filter : {},
        validation: grant.validation ?? {},
        fields: grant.fields ?? ['*'],
      }));
    /** What identifies a rule, so an unchanged one is left exactly where it is. */
    const sigOf = (p) =>
      JSON.stringify([
        p.collection,
        p.action,
        p.permissions ?? {},
        p.validation ?? {},
        p.fields ?? ['*'],
      ]);

    const existing = await permissionsService.readByQuery({
      filter: { policy: { _eq: policyId } },
      limit: -1,
      fields: ['id', 'collection', 'action', 'permissions', 'validation', 'fields'],
    });
    const keep = new Map();
    const surplus = [];
    // `perm`, not `row`: `row` is the app_roles row this whole function is
    // about, and shadowing it here would put the wrong name in the log below.
    for (const perm of existing) {
      const sig = sigOf(perm);
      // The first occurrence of a rule is kept; any repeat is a duplicate from
      // an older concurrent save and is swept away below.
      if (keep.has(sig)) surplus.push(perm.id);
      else keep.set(sig, perm.id);
    }

    const missing = desired.filter((d) => !keep.has(sigOf(d)));
    if (missing.length) await permissionsService.createMany(missing);

    // Anything the catalog no longer asks for, plus the duplicates. Deleted
    // only AFTER the additions are safely in.
    const wanted = new Set(desired.map(sigOf));
    for (const [sig, id] of keep) if (!wanted.has(sig)) surplus.push(id);
    if (surplus.length) {
      await permissionsService.deleteMany(surplus);
      if (surplus.length > 80) {
        log(`WARNING: '${row.name}' held ${surplus.length} surplus permission rows — cleared`);
      }
    }

    // Write-back with knex, NOT ItemsService: a service update would re-fire
    // this very hook and loop.
    await database('app_roles').where({ id: rowId }).update({
      directus_role: roleId,
      directus_policy: policyId,
    });
    log(`materialized '${row.name}': role ${roleId}, ${grants.length} permissions`);
  }

  /* ── validation (before write) ────────────────────────────────────────── */

  function validatePayload(payload) {
    if (payload.name !== undefined && isReserved(payload.name)) {
      throw new ValidationError(
        `'${payload.name}' is a reserved role name — the built-in roles are defined in code.`,
      );
    }
    const privs = parseJson(payload.privileges);
    if (privs !== null && privs !== undefined) {
      if (privs === UNPARSEABLE || typeof privs !== 'object' || Array.isArray(privs)) {
        throw new ValidationError('privileges must be an object of { privilege: boolean }');
      }
      // Unknown keys are REFUSED, not stripped. Stripping was the original
      // rule — "a crafted payload cannot smuggle a privilege the catalog will
      // only grow to support later" — and it was right about smuggling and
      // wrong about what happens next: a PATCH whose privileges are ALL
      // unknown stripped down to `{}`, which Directus then stored, replacing
      // the whole map. A non-owner sending `{ admin_access: true }` did not
      // gain admin_access; it silently zeroed a Supervisor role instead. A
      // payload that names something outside the catalog is a payload that
      // does not know what it is doing, and it must not be allowed to write.
      const unknown = Object.keys(privs).filter((k) => !CATALOG[k]);
      if (unknown.length) {
        throw new ValidationError(
          `unknown privilege(s): ${unknown.join(', ')} — nothing outside the catalog can be granted`,
        );
      }
      const clean = {};
      for (const k of Object.keys(privs)) clean[k] = Boolean(privs[k]);
      payload.privileges = clean;
    }
    const brands = parseJson(payload.brands);
    if (brands !== null && brands !== undefined && !Array.isArray(brands)) {
      throw new ValidationError('brands must be an array of brand ids');
    }
    const stores = parseJson(payload.stores);
    if (stores !== null && stores !== undefined && !Array.isArray(stores)) {
      throw new ValidationError('stores must be an array of branch ids');
    }
    return payload;
  }

  /**
   * THE CEILING. A non-owner may edit roles only within what they hold.
   *
   * The Roles page disables the toggles a person cannot grant, but a page is
   * not a boundary — a crafted PATCH is. So the same three rules run here, on
   * the caller's accountability, for anyone who is not the Directus owner:
   *
   *   1. they must hold manage_roles themselves;
   *   2. they may not grant a privilege their own role does not hold;
   *   3. they may not edit or delete the role they are signed in with.
   *
   * Together with the CATALOG (which cannot express admin_access, vendors or
   * AI settings at all) this is what keeps the owner's capabilities the
   * owner's: nothing on this list reaches them, and the list is all a role
   * editor can touch.
   */
  /**
   * THE FINE-GRAINED KEYS ARE THE OWNER'S TO SET (owner, 2026-10-06).
   *
   * Everyone else who can open the Roles page sees only the shared list, so a
   * save from them must neither set these keys nor wipe them: `privileges` is
   * one JSON column, and a PATCH replaces it whole — a WeCare Admin saving a
   * role would otherwise erase every switch the owner had set on it.
   *
   * So for a non-owner: whatever they sent for these keys is dropped, and on an
   * update the stored values are carried over untouched. Since 2026-11-15 the
   * same holds for ADMINISTRATOR_ONLY_PRIVILEGES (the major shared switches).
   */
  async function keepOwnerPrivileges(payload, context, keys = []) {
    const acc = context?.accountability;
    if (!acc || acc.admin || !payload?.privileges) return payload;
    // One shared map cannot carry several rows' stored keys; the page never
    // sends a batch, so refuse rather than wipe.
    if (keys.length > 1) {
      throw new ValidationError('Save roles one at a time.');
    }
    const next = {};
    for (const [k, v] of Object.entries(payload.privileges)) {
      if (!isProtectedPrivilege(k)) next[k] = v;
    }
    if (keys.length === 1) {
      const row = await loadRow(keys[0]);
      for (const [k, v] of Object.entries(row?.privileges ?? {})) {
        if (isProtectedPrivilege(k) && typeof v === 'boolean') next[k] = v;
      }
    }
    payload.privileges = next;
    return payload;
  }

  async function enforceCeiling(payload, context, keys = []) {
    const acc = context?.accountability;
    if (!acc || acc.admin) return payload; // the owner is unrestricted
    if (!acc.role) throw new ForbiddenishError('No role on this session.');
    const mine = await database('app_roles').where({ directus_role: acc.role }).first();
    const held = parseJson(mine?.privileges) ?? {};
    if (!held.manage_roles) {
      throw new ForbiddenishError('Your role does not include managing roles.');
    }
    for (const key of keys) {
      const row = await loadRow(key);
      if (row?.directus_role && row.directus_role === acc.role) {
        throw new ForbiddenishError(
          'You cannot change the role you are signed in with. Ask the project owner.',
        );
      }
    }
    if (payload && payload.privileges) {
      for (const [k, on] of Object.entries(payload.privileges)) {
        // Protected keys here are the stored ones carried over, not a grant.
        if (isProtectedPrivilege(k)) continue;
        if (on && !held[k]) {
          throw new ForbiddenishError(`You cannot grant '${k}' — your own role does not hold it.`);
        }
      }
    }
    return payload;
  }

  filter('app_roles.items.create', async (payload, _meta, context) =>
    enforceCeiling(await keepOwnerPrivileges(validatePayload(payload), context), context),
  );
  filter('app_roles.items.update', async (payload, meta, context) => {
    // A builtin row is display-only. Refuse edits to anything but description.
    for (const key of meta.keys ?? []) {
      const row = await loadRow(key);
      if (row?.builtin) {
        const touched = Object.keys(payload).filter((k) => !['description'].includes(k));
        if (touched.length)
          throw new ForbiddenishError(
            `'${row.name}' is a built-in role — it is defined in code, not here.`,
          );
      }
    }
    return enforceCeiling(
      await keepOwnerPrivileges(validatePayload(payload), context, meta.keys ?? []),
      context,
      meta.keys ?? [],
    );
  });

  // Deleting a row tears the materialized artifacts down BEFORE the row goes,
  // while we can still read which role/policy it owned.
  filter('app_roles.items.delete', async (keys, _meta, context) => {
    await enforceCeiling(null, context, keys);
    for (const key of keys) {
      const row = await loadRow(key);
      if (!row) continue;
      if (row.builtin)
        throw new ForbiddenishError(`'${row.name}' is a built-in role and cannot be deleted.`);
      const schema = await getSchema();
      const opts = { schema, accountability: null, knex: database };
      try {
        if (row.directus_policy) {
          const permissionsService = new PermissionsService(opts);
          const stale = await permissionsService.readByQuery({
            filter: { policy: { _eq: row.directus_policy } },
            limit: -1,
            fields: ['id'],
          });
          if (stale.length) await permissionsService.deleteMany(stale.map((p) => p.id));
          await database('directus_access').where({ policy: row.directus_policy }).del();
          await new PoliciesService(opts).deleteOne(row.directus_policy);
        }
        if (row.directus_role) {
          // Throws while users still hold the role — exactly right: reassign
          // people first, then delete. The portal surfaces the message.
          await new RolesService(opts).deleteOne(row.directus_role);
        }
        log(`tore down materialized role for '${row.name}'`);
      } catch (err) {
        const conflict = new ValidationError(
          `Cannot delete '${row.name}': ${err?.message ?? err}. Reassign its users to another role first.`,
        );
        // A role still in use is a CONFLICT, not malformed input.
        conflict.status = 409;
        throw conflict;
      }
    }
    return keys;
  });

  /*
   * A PER-PERSON BLOCK ON MANAGING USERS (owner, 26 Nov 2026).
   *
   * On 25 Nov a WeCare Supervisor promoted an agent to WeCare Supervisor. User
   * management is a ROLE privilege that colleagues share, so the owner asked
   * for a block on one PERSON instead: `directus_users.user_admin_blocked_until`.
   * While that date is in the future the person cannot create, edit or delete
   * other users - however they reach Directus (portal, API, SDK). Their own
   * profile stays editable. It lifts by itself on the date.
   *
   * Only the Administrator (admin_access) sets the field: anyone else's payload
   * has it removed, so a blocked person cannot clear their own block. Mirrors
   * `isUserAdminBlocked` in packages/shared-types. A database without the
   * column yet blocks nobody.
   */
  const USER_ADMIN_BLOCK_FIELD = 'user_admin_blocked_until';

  async function userAdminBlockedUntil(userId) {
    if (!userId) return null;
    try {
      const row = await database('directus_users')
        .where({ id: userId })
        .first(USER_ADMIN_BLOCK_FIELD);
      const raw = row?.[USER_ADMIN_BLOCK_FIELD];
      if (!raw) return null;
      const t = new Date(raw).getTime();
      return Number.isFinite(t) && t > Date.now() ? new Date(t) : null;
    } catch {
      return null; // the column is not there yet: nobody is blocked
    }
  }

  function stripUserAdminBlock(payload, context) {
    const acc = context?.accountability;
    if (payload && typeof payload === 'object' && acc && !acc.admin) {
      delete payload[USER_ADMIN_BLOCK_FIELD];
    }
  }

  async function refuseIfUserAdminBlocked(context, touchesOthers) {
    const acc = context?.accountability;
    if (!touchesOthers || !acc || acc.admin || !acc.user) return;
    const until = await userAdminBlockedUntil(acc.user);
    if (until) {
      throw new ForbiddenishError(
        `You may not create or change users until ${until.toISOString().slice(0, 10)} - blocked by the Administrator.`,
      );
    }
  }

  filter('users.create', async (payload, _meta, context) => {
    stripUserAdminBlock(payload, context);
    await refuseIfUserAdminBlocked(context, true);
    return payload;
  });

  filter('users.update', async (payload, meta, context) => {
    stripUserAdminBlock(payload, context);
    const self = context?.accountability?.user;
    const others = (meta?.keys ?? []).some((k) => String(k) !== String(self));
    await refuseIfUserAdminBlocked(context, others);
    return payload;
  });

  filter('users.delete', async (keys, _meta, context) => {
    const self = context?.accountability?.user;
    const others = (keys ?? []).some((k) => String(k) !== String(self));
    await refuseIfUserAdminBlocked(context, others);
    return keys;
  });

  /*
   * A CUSTOM MESSAGE TO A BRANCH (owner, 26 Nov 2026) - `kind: 'custom'` on
   * the branch-notification outbox, no ticket. Mirrors BRANCH_MESSAGE_* in
   * packages/shared-types/src/branch-message.ts (branch-message.test.ts fails
   * if they drift). A ticket's notification (no kind) is not touched here.
   *
   * The row is REBUILT from four things - the branch, the text, an optional
   * order number, and queued - so a custom message can never carry a ticket,
   * customer details or a pre-set status, whatever the caller sent.
   */
  const BRANCH_MESSAGE_KIND = 'custom';
  const BRANCH_MESSAGE_MAX = 500;
  const BRANCH_MESSAGE_PER_HOUR = 5;

  filter('store_notifications.items.create', async (payload, _meta, context) => {
    if (payload?.kind !== BRANCH_MESSAGE_KIND) return payload;
    const acc = context?.accountability;
    if (acc && !acc.admin) {
      if (!acc.role) throw new ForbiddenishError('No role on this session.');
      const mine = await database('app_roles').where({ directus_role: acc.role }).first();
      const held = effectivePrivileges(parseJson(mine?.privileges) ?? {}, mine?.name ?? '');
      if (held.send_branch_messages !== true) {
        throw new ForbiddenishError('Your role does not include sending messages to branches.');
      }
    }
    const text = String(payload.description ?? '').trim();
    if (!text) throw new ValidationError('Write the message first.');
    if (text.length > BRANCH_MESSAGE_MAX) {
      throw new ValidationError(`The message is longer than ${BRANCH_MESSAGE_MAX} characters.`);
    }
    const storeId = typeof payload.store === 'object' ? payload.store?.id : payload.store;
    if (!storeId) throw new ValidationError('Choose a branch.');
    const store = await database('stores').where({ id: storeId }).first();
    if (!store) throw new ValidationError('That branch does not exist.');
    if (!String(store.sarapos_outlet_id ?? '').trim()) {
      throw new ValidationError(
        'This branch is not connected to SaraPOS, so it cannot receive messages.',
      );
    }
    const since = new Date(Date.now() - 3_600_000);
    const recent = await database('store_notifications')
      .where({ store: storeId, kind: BRANCH_MESSAGE_KIND })
      .where('date_created', '>', since)
      .count({ n: '*' })
      .first();
    if (Number(recent?.n ?? 0) >= BRANCH_MESSAGE_PER_HOUR) {
      throw new ValidationError(
        `This branch already received ${BRANCH_MESSAGE_PER_HOUR} messages in the last hour. Call the branch instead, or try again later.`,
      );
    }
    const order = String(payload.order_id ?? '')
      .trim()
      .slice(0, 40);
    /* WHO SENT IT, KEPT ON THE MESSAGE (owner, 26 Nov 2026: "ensure the user
       who sends a message and the message and everything is tracked").
       `user_created` links the account; this is the name and employee id as
       they were when it was sent, so the record still says who even after the
       account is renamed or deleted. */
    let sender = null;
    if (acc?.user) {
      try {
        sender = await database('directus_users')
          .where({ id: acc.user })
          .first('first_name', 'last_name', 'login_name', 'email');
      } catch {
        sender = null;
      }
    }
    const senderName = [sender?.first_name, sender?.last_name].filter(Boolean).join(' ').trim();
    return {
      kind: BRANCH_MESSAGE_KIND,
      store: storeId,
      description: text,
      order_id: order || null,
      status: 'queued',
      attempts: 0,
      sender_name: senderName || null,
      sender_login: String(sender?.login_name ?? sender?.email ?? '').trim() || null,
      ...(store.vendor ? { vendor: store.vendor } : {}),
    };
  });

  /*
   * A BRAND OR BRANCH IN USE IS NEVER DELETED (owner, 29 Nov 2026).
   *
   * On 28 Sep the brands and 141 branches were deleted and re-created with
   * new ids. Every Area Manager role still named the OLD brand ids, and a role
   * restricted to a brand that no longer exists matches nothing - so Fahd
   * (Poshak) and the other brand managers silently saw no tickets for two
   * months, with no error anywhere.
   *
   * Brands never change (owner: "the brand names always remain same"), so a
   * delete of one still in use is always a mistake. Branches open and close:
   * a closed branch is marked closed (`status`), never deleted, because its
   * tickets point at it. Refused for EVERYONE, the Administrator included -
   * the 28 Sep deletions were made by an admin.
   */
  const asIds = (v) => {
    const arr = Array.isArray(v) ? v : (parseJson(v) ?? []);
    return Array.isArray(arr) ? arr.map((x) => String(x?.id ?? x)) : [];
  };
  const listOf = (keys) => (Array.isArray(keys) ? keys : [keys]).filter(Boolean).map(String);

  async function rolesUsing(column, ids) {
    const rows = await database('app_roles').select('name', column);
    return rows.filter((r) => asIds(r[column]).some((id) => ids.includes(id))).map((r) => r.name);
  }

  filter('brands.items.delete', async (keys) => {
    const ids = listOf(keys);
    if (!ids.length) return keys;
    const roles = await rolesUsing('brands', ids);
    if (roles.length) {
      throw new ForbiddenishError(
        `This brand is used by the role(s) ${roles.join(', ')} - remove it there first. Brands are never deleted while in use.`,
      );
    }
    const used = await database('stores').whereIn('brand', ids).count({ n: '*' }).first();
    if (Number(used?.n ?? 0) > 0) {
      throw new ForbiddenishError(
        `This brand still has ${used.n} branch(es). Brands are never deleted while branches belong to them.`,
      );
    }
    return keys;
  });

  filter('stores.items.delete', async (keys) => {
    const ids = listOf(keys);
    if (!ids.length) return keys;
    const roles = await rolesUsing('stores', ids);
    if (roles.length) {
      throw new ForbiddenishError(
        `This branch is used by the role(s) ${roles.join(', ')} - remove it there first.`,
      );
    }
    const tickets = await database('tickets').whereIn('store', ids).count({ n: '*' }).first();
    if (Number(tickets?.n ?? 0) > 0) {
      throw new ForbiddenishError(
        `This branch has ${tickets.n} ticket(s). Set its status to closed instead of deleting it, so its history stays.`,
      );
    }
    return keys;
  });

  /* ONE WORD PER MEANING (owner, 2 Dec 2026: "we have one source of truth and
     not 2 terms for the same value"). The words live in option_lists; prod held
     "Operation" beside "Operations", "MKT-Activity" beside "Marketing", and
     "Was compensated" (plus agents' NAMES) beside "Compensated", so each filter
     offered both and picking the rare one showed nothing. A known old spelling
     is stored as the list's word; anything not on the list is refused. */
  const VOCAB_ALIASES = {
    operation: 'operations',
    mktactivity: 'marketing',
    callcentre: 'customercare',
    callcenter: 'customercare',
    wascompensated: 'compensated',
    wasnotcompensated: 'notcompensated',
  };
  const vocabKey = (s) =>
    String(s ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '');
  const VOCAB_FIELDS = {
    coupon_approvals: [['issuing_side', 'issuing_side', 'Issuing side']],
    compensation_rules: [['issuing_side', 'issuing_side', 'Issuing side']],
    tickets: [['compensation', 'compensation', 'Compensation']],
  };
  async function canonicalVocab(collection, payload) {
    if (!payload || typeof payload !== 'object') return payload;
    for (const [field, list, label] of VOCAB_FIELDS[collection] ?? []) {
      if (!(field in payload)) continue;
      const raw = payload[field];
      if (raw === null || String(raw).trim() === '') {
        payload[field] = null;
        continue;
      }
      const words = await database('option_lists')
        .where({ list, active: true })
        .select('value')
        .catch(() => []);
      if (!words.length) continue; // list unreadable: never block a save on it
      const key = VOCAB_ALIASES[vocabKey(raw)] ?? vocabKey(raw);
      const hit = words.find((w) => vocabKey(w.value) === key);
      if (!hit) {
        throw new ValidationError(
          `${label} "${String(raw).trim()}" is not on the ${label} list. Choose one of: ${words.map((w) => w.value).join(', ')}.`,
        );
      }
      payload[field] = hit.value;
    }
    return payload;
  }
  for (const collection of Object.keys(VOCAB_FIELDS)) {
    filter(`${collection}.items.create`, (payload) => canonicalVocab(collection, payload));
    filter(`${collection}.items.update`, (payload) => canonicalVocab(collection, payload));
  }

  /* A REJECTED COUPON LEAVES THE TICKET NOT COMPENSATED (owner, 2 Dec 2026:
     Compensation said 264, Ticket breakdown 267). The agent's request marks the
     ticket "Compensated" up front; when the request was rejected nothing changed
     it back, so 12 November tickets claimed a coupon the customer never got.
     So a rejection that leaves the ticket with no live coupon (not rejected,
     not removed) sets it to Not Compensated. Nothing here ever turns a
     ticket back to Compensated - that stays the agent's decision. */
  action('coupon_approvals.items.update', async (meta) => {
    if (meta?.payload?.status !== 'rejected') return;
    try {
      const keys = listOf(meta.keys);
      const rows = await database('coupon_approvals').whereIn('id', keys).select('ticket');
      const ticketIds = [
        ...new Set(
          rows
            .map((r) => r.ticket)
            .filter(Boolean)
            .map(String),
        ),
      ];
      if (!ticketIds.length) return;
      const schema = await getSchema();
      const tickets = new services.ItemsService('tickets', { schema, accountability: null });
      for (const id of ticketIds) {
        const live = await database('coupon_approvals')
          .where({ ticket: id })
          .whereNot('status', 'rejected')
          .whereNull('removed_at')
          .count({ n: '*' })
          .first();
        if (Number(live?.n ?? 0) > 0) continue;
        const t = await database('tickets').where({ id }).first('compensation');
        if (String(t?.compensation ?? '') !== 'Compensated') continue;
        await tickets.updateOne(id, { compensation: 'Not Compensated' });
      }
    } catch (err) {
      warn(`ticket compensation follow-up failed: ${err?.message ?? err}`);
    }
  });

  action('app_roles.items.create', async (meta) => {
    try {
      await materialize(meta.key);
    } catch (err) {
      warn(`materialize failed: ${err?.message ?? err}`);
    }
  });
  action('app_roles.items.update', async (meta) => {
    for (const key of meta.keys ?? []) {
      try {
        await materialize(key);
      } catch (err) {
        warn(`materialize failed: ${err?.message ?? err}`);
      }
    }
  });
};
