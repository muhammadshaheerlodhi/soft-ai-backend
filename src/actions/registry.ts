import { z } from "zod";
import type { MemberContext } from "../auth/member-context.js";
import { can } from "../auth/permissions.js";

/**
 * The action registry: every change Soft AI may PROPOSE, in one list.
 *
 * Soft AI never writes to the ERP itself. An action is only a proposal; after
 * the user confirms, the ERP's OWN service function runs it in the user's
 * browser (see the panel's action handlers), so the ERP's numbering, posting,
 * permissions (RLS) and audit log all apply exactly as if the user did it.
 *
 * Each entry says:
 *   name / description  - what the AI sees
 *   parameters          - allowed inputs (checked by our code, sent to the AI)
 *   anyPermission       - ERP permissions that allow it (owners/admins: everything)
 *   risk                - low: may run straight away (with Undo) when the user asked
 *                         for exactly this; medium/high: ALWAYS needs Confirm
 *   record              - which ERP record it creates/changes (checked afterwards)
 *   refs                - records it refers to; each must exist in THIS organization
 *   normalize / check   - fill defaults (dates = today) and business checks
 *   preview             - what the confirmation card shows
 *   undo                - how it is undone, or null if it cannot be
 *
 * Phase 1 (Dec 2026): email, stock post, invoice/PO post, delete, theme.
 * Phase 2 (Dec 2026): expense approve, journal (not payment/receipt vouchers),
 * vendor bill, GRN, production order, calendar — Confirm / Allow always.
 * Phase 3 (Dec 2026): Conversations note, task/project updates, attendance mark,
 * invoice PDF attach on email. Payments / recording money received stay out forever.
 */

export type RiskLevel = "low" | "medium" | "high";
export type RefType =
  | "customer" | "vendor" | "product" | "employee" | "leave_type" | "leave_request"
  | "lead" | "expense_account" | "cash_account" | "bank_account" | "project"
  | "warehouse" | "invoice" | "purchase_order" | "quotation" | "expense" | "task"
  | "account" | "vendor_bill" | "goods_receipt" | "production_order" | "calendar_event"
  | "inbox_conversation";
export type RecordKind =
  | "customer" | "lead" | "invoice" | "quotation" | "purchase_order" | "expense"
  | "leave_request" | "task" | "product" | "stock_adjustment" | "inbox_message" | "company_theme"
  | "journal_entry" | "vendor_bill" | "goods_receipt" | "production_order" | "calendar_event"
  | "project" | "attendance";

export interface RefSpec {
  type: RefType;
  id: string;
}
/** Answer of soft_ai.action_refs: "type:id" -> details (name, status, ...). */
export type RefInfo = Record<string, Record<string, unknown>>;

export interface PreviewContext {
  refs: RefInfo;
  currency: string;
}

export interface ActionPreview {
  title: string;
  fields: { label: string; value: string }[];
  lines?: { description: string; quantity: number; unitPrice: string; total: string }[];
  totals?: { label: string; value: string }[];
  notes: string[];
  /** What Undo will do, or null when it cannot be undone. */
  undo: string | null;
}

export type UndoKind = "delete" | "restore_status";

export interface ActionDefinition<P = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: z.ZodObject<z.ZodRawShape>;
  /** Permissions that let the AI even see this action tool (OR). */
  anyPermission: string[];
  /**
   * Exact permission(s) required for THESE params (OR within the list).
   * Used after args are parsed so delete_customer cannot run with only projects.edit.
   */
  permissionsFor?: (p: P) => string[];
  risk: RiskLevel;
  record: RecordKind;
  /** ERP page of the record afterwards. */
  pagePath: (recordId: string) => string;
  statusText: string;
  refs: (p: P) => RefSpec[];
  normalize?: (p: P, today: string, refs: RefInfo) => P;
  /** Business checks with the referenced records. Returns a message for the AI, or null. */
  check?: (p: P, refs: RefInfo) => string | null;
  preview: (p: P, ctx: PreviewContext) => ActionPreview;
  /** Status the record must have after it ran (checked before "executed" is recorded). */
  executedStatus?: (p: P) => string;
  undo: { kind: UndoKind; label: string } | null;
}

/** Module permission required to delete each Soft AI-deletable record type. */
export const DELETE_PERMISSIONS: Record<string, string[]> = {
  customer: ["crm.edit"],
  lead: ["crm.edit"],
  product: ["inventory.edit"],
  invoice: ["sales.edit"],
  quotation: ["sales.edit"],
  purchase_order: ["purchases.edit"],
  expense: ["accounting.edit"],
  task: ["projects.edit"],
};

// ---------- shared pieces ----------

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD");
const uuid = z.string().uuid();
const money = z.number().min(0).max(1_000_000_000);
const notes = z.string().max(1000).optional();

const saleLine = z.object({
  product_id: uuid.optional().describe("Product id from find_records (leave out for a free-text line)"),
  description: z.string().min(1).max(500).optional().describe("Line text; defaults to the product name"),
  quantity: z.number().gt(0).max(1_000_000),
  unit_price: money,
  discount_percent: z.number().min(0).max(100).optional(),
  tax_rate: z.number().min(0).max(100).optional().describe("Tax percent for this line, if the user gave one"),
});
type SaleLine = z.infer<typeof saleLine>;
const saleLines = z.array(saleLine).min(1).max(50);

const purchaseLine = saleLine.omit({ discount_percent: true });
const purchaseLines = z.array(purchaseLine).min(1).max(50);

export function ref(refs: RefInfo, type: RefType, id: string | undefined | null): Record<string, unknown> {
  return (id && refs[`${type}:${id}`]) || {};
}
function refName(refs: RefInfo, type: RefType, id: string | undefined | null): string {
  return String(ref(refs, type, id).name ?? "");
}
export function formatMoney(value: number, currency: string): string {
  return `${currency} ${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
const round2 = (n: number) => Math.round(n * 100) / 100;
const label = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Product lines: fill the description from the product name. */
function withDescriptions<T extends SaleLine>(lines: T[], refs: RefInfo): T[] {
  return lines.map((l) => ({ ...l, description: l.description ?? (refName(refs, "product", l.product_id) || undefined) }));
}
function lineRefs(lines: { product_id?: string }[]): RefSpec[] {
  return lines.filter((l) => l.product_id).map((l) => ({ type: "product" as const, id: l.product_id! }));
}
function missingDescription(lines: { description?: string }[]): string | null {
  return lines.some((l) => !l.description) ? "Each line needs a product_id or a description." : null;
}

/**
 * Estimated totals for the card: quantity x price, minus discount, plus tax.
 * The ERP calculates the final amounts when it saves (it may also apply
 * company taxes and charges); the result card shows the real total afterwards.
 */
function linePreview(lines: SaleLine[], currency: string) {
  let subtotal = 0;
  let tax = 0;
  const out = lines.map((l) => {
    const net = round2(l.quantity * l.unit_price * (1 - (l.discount_percent ?? 0) / 100));
    subtotal += net;
    tax += round2(net * ((l.tax_rate ?? 0) / 100));
    return { description: l.description ?? "", quantity: l.quantity, unitPrice: formatMoney(l.unit_price, currency), total: formatMoney(net, currency) };
  });
  const totals = [
    { label: "Subtotal", value: formatMoney(round2(subtotal), currency) },
    ...(tax > 0 ? [{ label: "Tax", value: formatMoney(round2(tax), currency) }] : []),
    { label: "Estimated total", value: formatMoney(round2(subtotal + tax), currency) },
  ];
  return { lines: out, totals };
}

function optionalFields(pairs: [string, unknown][]): { label: string; value: string }[] {
  return pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([l, v]) => ({ label: l, value: String(v) }));
}

const DRAFT_UNDO = "Undo deletes the draft";

// ---------- the actions ----------

const createCustomer = z.object({
  name: z.string().trim().min(1).max(200).describe("Customer or company name"),
  email: z.string().email().max(200).optional(),
  phone: z.string().max(50).optional(),
  address: z.string().max(500).optional().describe("Billing address as one line"),
  tax_number: z.string().max(50).optional(),
  notes,
});

const createLead = z.object({
  contact_name: z.string().trim().min(1).max(200),
  company: z.string().max(200).optional(),
  email: z.string().email().max(200).optional(),
  phone: z.string().max(50).optional(),
  source: z.enum(["website", "referral", "cold_call", "social_media", "advertisement", "email", "other", "facebook_ad", "instagram_ad", "linkedin", "whatsapp", "walk_in", "website_form"]).optional(),
  estimated_value: money.optional(),
  notes,
});

const leadStatus = z.enum(["new", "contacted", "qualified", "proposal", "negotiation", "won", "lost"]);
const updateLeadStatus = z.object({
  lead_id: uuid.describe("Lead id from find_records"),
  status: leadStatus,
});

const createInvoice = z.object({
  customer_id: uuid.describe("Customer id from find_records"),
  invoice_date: isoDate.optional().describe("Defaults to today"),
  due_date: isoDate.optional(),
  items: saleLines,
  notes,
});

const createQuotation = z.object({
  customer_id: uuid.describe("Customer id from find_records"),
  quotation_date: isoDate.optional().describe("Defaults to today"),
  valid_until: isoDate.optional(),
  items: saleLines,
  notes,
});

const createPurchaseOrder = z.object({
  vendor_id: uuid.describe("Vendor id from find_records"),
  order_date: isoDate.optional().describe("Defaults to today"),
  expected_delivery_date: isoDate.optional(),
  items: purchaseLines,
  notes,
});

const paymentMethod = z.enum(["cash", "bank_transfer", "cheque", "credit_card", "online", "other"]);
const createExpense = z.object({
  expense_account_id: uuid.describe("Expense account id from find_records type expense_account"),
  description: z.string().trim().min(1).max(500),
  amount: z.number().gt(0).max(1_000_000_000),
  expense_date: isoDate.optional().describe("Defaults to today"),
  payment_method: paymentMethod.optional().describe("Defaults to cash"),
  cash_account_id: uuid.optional().describe("Required for cash: find_records type cash_account"),
  bank_account_id: uuid.optional().describe("Required for bank_transfer or cheque: find_records type bank_account"),
  vendor_id: uuid.optional(),
  category: z.string().max(100).optional(),
  tax_rate: z.number().min(0).max(100).optional(),
  reference: z.string().max(100).optional(),
  notes,
});

const createLeaveRequest = z.object({
  employee_id: uuid.describe("Employee id from find_records"),
  leave_type_id: uuid.describe("Leave type id from find_records"),
  start_date: isoDate,
  end_date: isoDate,
  days: z.number().min(0.5).max(366).optional().describe("Defaults to the number of calendar days"),
  reason: z.string().max(1000).optional(),
});

const leaveDecision = z.object({
  leave_request_id: uuid.describe("Leave request id from find_records type leave_request"),
});

const createTask = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().max(2000).optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional().describe("Defaults to medium"),
  due_date: isoDate.optional(),
  project_id: uuid.optional(),
  assigned_employee_id: uuid.optional().describe("Employee id from find_records"),
});

const createProduct = z.object({
  name: z.string().trim().min(1).max(200),
  selling_price: money,
  cost_price: money.optional().describe("Defaults to 0"),
  product_type: z.enum(["goods", "service", "consumable"]).optional().describe("Defaults to goods"),
  unit_of_measure: z.string().max(30).optional().describe("Defaults to pcs"),
  reorder_level: z.number().min(0).max(1_000_000).optional().describe("Defaults to 0"),
  sku: z.string().max(60).optional().describe("Leave out to let the ERP number it"),
  description: z.string().max(2000).optional(),
});

const THEME_IDS = [
  "ocean-blue", "black-orange", "red-white", "green-white", "pink-white", "navy-gold",
  "teal-cream", "burgundy-ivory", "cobalt-silver", "forest-moss", "charcoal-cyan",
  "wine-blush", "indigo-night", "sand-brown", "arctic-blue", "lemon-graphite",
  "corporate-blue", "mint-fresh", "ruby-dark", "royal-purple", "slate-minimal",
  "sunset-orange", "emerald-classic", "midnight-violet",
] as const;

const stockLine = z.object({
  product_id: uuid.describe("Product id from find_records type product"),
  quantity_after: z.number().min(0).max(1_000_000_000).describe("New on-hand quantity after the adjustment"),
  quantity_before: z.number().min(0).max(1_000_000_000).optional().describe("Current on-hand; defaults to 0 if unknown"),
  unit_cost: money.optional(),
});

const sendConversationEmail = z.object({
  to: z.string().trim().email().max(320),
  contact_name: z.string().trim().min(1).max(120).describe("Name shown on the Conversations thread"),
  subject: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(20_000),
  conversation_id: uuid.optional().describe("Existing Conversations thread id; omit to start a new one"),
  attach_invoice_id: uuid
    .optional()
    .describe(
      "Optional invoice id from find_records type invoice. Softoras builds the PDF server-side and attaches it. Never invent file bytes or URLs.",
    ),
});

const addConversationNote = z.object({
  conversation_id: uuid.describe("Conversations thread id from find_records type inbox_conversation"),
  note: z.string().trim().min(1).max(20_000),
});

const updateTaskStatus = z.object({
  task_id: uuid.describe("Task id from find_records type task"),
  status: z.enum(["to_do", "in_progress", "review", "completed"]),
});

const updateTask = z.object({
  task_id: uuid.describe("Task id from find_records type task"),
  title: z.string().trim().min(1).max(200).optional(),
  status: z.enum(["to_do", "in_progress", "review", "completed"]).optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
  due_date: isoDate.optional(),
  assigned_employee_id: uuid.optional().describe("Employee id from find_records type employee"),
});

const updateProjectStatus = z.object({
  project_id: uuid.describe("Project id from find_records type project"),
  status: z.enum(["planning", "active", "on_hold", "completed", "cancelled"]),
});

const markAttendance = z.object({
  employee_id: uuid.describe("Employee id from find_records type employee"),
  attendance_date: isoDate.describe("Date to mark (YYYY-MM-DD)"),
  status: z.enum(["present", "absent", "late", "half_day", "leave"]),
  notes: z.string().trim().max(500).optional(),
});

const createAndPostStockAdjustment = z.object({
  warehouse_id: uuid.describe("Warehouse id from find_records type warehouse"),
  reason: z.string().trim().min(1).max(500).optional(),
  notes: notes,
  items: z.array(stockLine).min(1).max(50),
});

const postInvoice = z.object({
  invoice_id: uuid.describe("Draft invoice id from find_records type invoice status draft"),
});

const postPurchaseOrder = z.object({
  purchase_order_id: uuid.describe("Draft purchase order id from find_records type purchase_order status draft"),
});

const deleteRecord = z.object({
  record_type: z.enum(["customer", "lead", "product", "invoice", "quotation", "purchase_order", "expense", "task"]),
  record_id: uuid,
});

const updateThemeOrBranding = z.object({
  theme_id: z.enum(THEME_IDS).describe("SaaS Configurator preset id, e.g. ocean-blue"),
});

const approveExpense = z.object({
  expense_id: uuid.describe("Pending expense id from find_records type expense status pending"),
});

const journalLine = z.object({
  account_id: uuid.describe("GL account id from find_records type account"),
  description: z.string().max(500).optional(),
  debit: money.optional().describe("Debit amount; use 0 or omit when crediting"),
  credit: money.optional().describe("Credit amount; use 0 or omit when debiting"),
});

const createAndPostJournalEntry = z.object({
  entry_date: isoDate.optional(),
  description: z.string().trim().min(1).max(500),
  lines: z.array(journalLine).min(2).max(50),
});

const createDraftVendorBill = z.object({
  vendor_id: uuid,
  purchase_order_id: uuid.optional(),
  bill_date: isoDate.optional(),
  due_date: isoDate.optional(),
  notes: notes,
  items: saleLines,
});

const postVendorBill = z.object({
  vendor_bill_id: uuid.describe("Draft vendor bill id from find_records type vendor_bill status draft"),
});

const createGoodsReceiptFromPo = z.object({
  purchase_order_id: uuid.describe("Confirmed/processing PO id from find_records type purchase_order"),
});

const confirmGoodsReceipt = z.object({
  goods_receipt_id: uuid.describe("Draft goods receipt id from find_records type goods_receipt status draft"),
});

const createProductionOrder = z.object({
  product_id: uuid.describe("Finished good product id"),
  bom_id: uuid.optional().describe("Bill of materials id; when set, materials are loaded from the BOM"),
  planned_quantity: z.number().gt(0).max(1_000_000),
  notes: notes,
  materials: z
    .array(
      z.object({
        raw_material_id: uuid,
        planned_quantity: z.number().gt(0).max(1_000_000),
        unit_cost: money.optional(),
      }),
    )
    .min(1)
    .max(100)
    .optional()
    .describe("Required when bom_id is omitted"),
});

const updateProductionOrderStatus = z.object({
  production_order_id: uuid,
  status: z.enum(["confirmed", "in_progress", "completed"]).describe("Release / start / complete (not cancel)"),
  produced_quantity: z.number().min(0).max(1_000_000).optional().describe("When completing; defaults to planned qty"),
});

const createCalendarEvent = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  start_time: z.string().min(1).describe("ISO datetime"),
  end_time: z.string().min(1).describe("ISO datetime"),
  all_day: z.boolean().optional(),
  location: z.string().max(200).optional(),
});

const updateCalendarEvent = z.object({
  calendar_event_id: uuid,
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  start_time: z.string().min(1).optional(),
  end_time: z.string().min(1).optional(),
  all_day: z.boolean().optional(),
  location: z.string().max(200).optional(),
});

const deleteCalendarEvent = z.object({
  calendar_event_id: uuid,
});

function daysBetween(start: string, end: string): number {
  return Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;
}

export const ACTIONS: ActionDefinition<any>[] = [ // eslint-disable-line @typescript-eslint/no-explicit-any
  {
    name: "create_customer",
    description: "Create a new customer. Ask for the name if it is missing; other fields are optional.",
    parameters: createCustomer,
    anyPermission: ["crm.create"],
    risk: "low",
    record: "customer",
    pagePath: (id) => `/crm/customers/${id}`,
    statusText: "Preparing the new customer…",
    refs: () => [],
    preview: (p: z.infer<typeof createCustomer>) => ({
      title: "Create customer",
      fields: optionalFields([["Name", p.name], ["Email", p.email], ["Phone", p.phone], ["Address", p.address], ["Tax number", p.tax_number], ["Notes", p.notes]]),
      notes: [],
      undo: "Undo deletes the customer",
    }),
    undo: { kind: "delete", label: "Delete the customer" },
  },
  {
    name: "create_lead",
    description: "Create a new CRM lead (status New).",
    parameters: createLead,
    anyPermission: ["crm.create"],
    risk: "low",
    record: "lead",
    pagePath: (id) => `/crm/leads/${id}`,
    statusText: "Preparing the new lead…",
    refs: () => [],
    preview: (p: z.infer<typeof createLead>, ctx) => ({
      title: "Create lead",
      fields: optionalFields([
        ["Contact", p.contact_name], ["Company", p.company], ["Email", p.email], ["Phone", p.phone],
        ["Source", p.source && label(p.source)],
        ["Estimated value", p.estimated_value !== undefined ? formatMoney(p.estimated_value, ctx.currency) : undefined],
        ["Notes", p.notes],
      ]),
      notes: [],
      undo: "Undo deletes the lead",
    }),
    undo: { kind: "delete", label: "Delete the lead" },
  },
  {
    name: "update_lead_status",
    description: "Change the status of an existing lead (new, contacted, qualified, proposal, negotiation, won, lost).",
    parameters: updateLeadStatus,
    anyPermission: ["crm.edit"],
    risk: "low",
    record: "lead",
    pagePath: (id) => `/crm/leads/${id}`,
    statusText: "Preparing the status change…",
    refs: (p: z.infer<typeof updateLeadStatus>) => [{ type: "lead", id: p.lead_id }],
    check: (p: z.infer<typeof updateLeadStatus>, refs) =>
      ref(refs, "lead", p.lead_id).status === p.status ? `The lead is already "${p.status}".` : null,
    preview: (p: z.infer<typeof updateLeadStatus>, ctx) => {
      const lead = ref(ctx.refs, "lead", p.lead_id);
      return {
        title: "Change lead status",
        fields: optionalFields([["Lead", lead.name], ["Company", lead.company], ["Status", `${label(String(lead.status))} → ${label(p.status)}`]]),
        notes: [],
        undo: `Undo sets it back to ${label(String(lead.status))}`,
      };
    },
    executedStatus: (p: z.infer<typeof updateLeadStatus>) => p.status,
    undo: { kind: "restore_status", label: "Restore the previous status" },
  },
  {
    name: "create_draft_invoice",
    description:
      "Create a DRAFT customer invoice (not posted to the accounts, not sent). Find the customer and products with find_records first. Use the product's selling price unless the user gives another price.",
    parameters: createInvoice,
    anyPermission: ["sales.create"],
    risk: "medium",
    record: "invoice",
    pagePath: (id) => `/sales/invoices/${id}`,
    statusText: "Preparing the draft invoice…",
    refs: (p: z.infer<typeof createInvoice>) => [{ type: "customer", id: p.customer_id }, ...lineRefs(p.items)],
    normalize: (p: z.infer<typeof createInvoice>, today, refs) => ({ ...p, invoice_date: p.invoice_date ?? today, items: withDescriptions(p.items, refs) }),
    check: (p: z.infer<typeof createInvoice>) =>
      missingDescription(p.items) ?? (p.due_date && p.invoice_date && p.due_date < p.invoice_date ? "The due date is before the invoice date." : null),
    preview: (p: z.infer<typeof createInvoice>, ctx) => ({
      title: "Create draft invoice",
      fields: optionalFields([["Customer", refName(ctx.refs, "customer", p.customer_id)], ["Invoice date", p.invoice_date], ["Due date", p.due_date], ["Notes", p.notes]]),
      ...linePreview(p.items, ctx.currency),
      notes: ["Saved as a draft: not posted to the accounts and not sent to the customer."],
      undo: DRAFT_UNDO,
    }),
    executedStatus: () => "draft",
    undo: { kind: "delete", label: "Delete the draft invoice" },
  },
  {
    name: "create_quotation",
    description: "Create a DRAFT quotation for a customer. Find the customer and products with find_records first.",
    parameters: createQuotation,
    anyPermission: ["sales.create"],
    risk: "medium",
    record: "quotation",
    pagePath: (id) => `/sales/quotations/${id}`,
    statusText: "Preparing the quotation…",
    refs: (p: z.infer<typeof createQuotation>) => [{ type: "customer", id: p.customer_id }, ...lineRefs(p.items)],
    normalize: (p: z.infer<typeof createQuotation>, today, refs) => ({ ...p, quotation_date: p.quotation_date ?? today, items: withDescriptions(p.items, refs) }),
    check: (p: z.infer<typeof createQuotation>) =>
      missingDescription(p.items) ?? (p.valid_until && p.quotation_date && p.valid_until < p.quotation_date ? "'Valid until' is before the quotation date." : null),
    preview: (p: z.infer<typeof createQuotation>, ctx) => ({
      title: "Create quotation",
      fields: optionalFields([["Customer", refName(ctx.refs, "customer", p.customer_id)], ["Date", p.quotation_date], ["Valid until", p.valid_until], ["Notes", p.notes]]),
      ...linePreview(p.items, ctx.currency),
      notes: ["Saved as a draft: not sent to the customer."],
      undo: DRAFT_UNDO,
    }),
    executedStatus: () => "draft",
    undo: { kind: "delete", label: "Delete the draft quotation" },
  },
  {
    name: "create_purchase_order",
    description: "Create a DRAFT purchase order to a vendor. Find the vendor and products with find_records first. Use the product's cost price unless the user gives another price.",
    parameters: createPurchaseOrder,
    anyPermission: ["purchases.create"],
    risk: "medium",
    record: "purchase_order",
    pagePath: (id) => `/purchasing/orders/${id}`,
    statusText: "Preparing the purchase order…",
    refs: (p: z.infer<typeof createPurchaseOrder>) => [{ type: "vendor", id: p.vendor_id }, ...lineRefs(p.items)],
    normalize: (p: z.infer<typeof createPurchaseOrder>, today, refs) => ({ ...p, order_date: p.order_date ?? today, items: withDescriptions(p.items, refs) }),
    check: (p: z.infer<typeof createPurchaseOrder>) =>
      missingDescription(p.items) ??
      (p.expected_delivery_date && p.order_date && p.expected_delivery_date < p.order_date ? "The delivery date is before the order date." : null),
    preview: (p: z.infer<typeof createPurchaseOrder>, ctx) => ({
      title: "Create purchase order",
      fields: optionalFields([["Vendor", refName(ctx.refs, "vendor", p.vendor_id)], ["Order date", p.order_date], ["Expected delivery", p.expected_delivery_date], ["Notes", p.notes]]),
      ...linePreview(p.items, ctx.currency),
      notes: ["Saved as a draft: not sent to the vendor."],
      undo: DRAFT_UNDO,
    }),
    executedStatus: () => "draft",
    undo: { kind: "delete", label: "Delete the draft purchase order" },
  },
  {
    name: "create_expense",
    description:
      "Record an expense as PENDING (it is posted to the accounts only when someone approves it in the ERP). Needs the expense account (find_records expense_account) and, for cash, the cash account (cash_account) or, for bank transfer/cheque, the bank account (bank_account).",
    parameters: createExpense,
    anyPermission: ["accounting.create"],
    risk: "medium",
    record: "expense",
    pagePath: (id) => `/accounting/expenses/${id}`,
    statusText: "Preparing the expense…",
    refs: (p: z.infer<typeof createExpense>) => [
      { type: "expense_account", id: p.expense_account_id },
      ...(p.cash_account_id ? [{ type: "cash_account" as const, id: p.cash_account_id }] : []),
      ...(p.bank_account_id ? [{ type: "bank_account" as const, id: p.bank_account_id }] : []),
      ...(p.vendor_id ? [{ type: "vendor" as const, id: p.vendor_id }] : []),
    ],
    normalize: (p: z.infer<typeof createExpense>, today) => ({ ...p, expense_date: p.expense_date ?? today, payment_method: p.payment_method ?? "cash" }),
    check: (p: z.infer<typeof createExpense>) => {
      if (p.payment_method === "cash" && !p.cash_account_id) return "Cash expenses need cash_account_id (find_records type cash_account).";
      if ((p.payment_method === "bank_transfer" || p.payment_method === "cheque") && !p.bank_account_id)
        return "Bank transfer or cheque expenses need bank_account_id (find_records type bank_account).";
      return null;
    },
    preview: (p: z.infer<typeof createExpense>, ctx) => {
      const tax = round2(p.amount * ((p.tax_rate ?? 0) / 100));
      return {
        title: "Record expense",
        fields: optionalFields([
          ["Description", p.description],
          ["Expense account", refName(ctx.refs, "expense_account", p.expense_account_id)],
          ["Amount", formatMoney(p.amount, ctx.currency)],
          ["Tax", tax > 0 ? `${formatMoney(tax, ctx.currency)} (${p.tax_rate}%)` : undefined],
          ["Date", p.expense_date],
          ["Paid by", label(p.payment_method ?? "cash")],
          ["Paid from", refName(ctx.refs, "cash_account", p.cash_account_id) || refName(ctx.refs, "bank_account", p.bank_account_id) || undefined],
          ["Supplier", refName(ctx.refs, "vendor", p.vendor_id) || undefined],
          ["Category", p.category], ["Reference", p.reference], ["Notes", p.notes],
        ]),
        notes: ["Saved as Pending: nothing is posted to the accounts until it is approved."],
        undo: "Undo deletes the expense",
      };
    },
    executedStatus: () => "pending",
    undo: { kind: "delete", label: "Delete the expense" },
  },
  {
    name: "create_leave_request",
    description: "Create a leave request (status Pending) for an employee. Find the employee and leave type with find_records first.",
    parameters: createLeaveRequest,
    anyPermission: ["hr.create"],
    risk: "low",
    record: "leave_request",
    pagePath: () => `/hr/leave`,
    statusText: "Preparing the leave request…",
    refs: (p: z.infer<typeof createLeaveRequest>) => [{ type: "employee", id: p.employee_id }, { type: "leave_type", id: p.leave_type_id }],
    normalize: (p: z.infer<typeof createLeaveRequest>) => ({ ...p, days: p.days ?? daysBetween(p.start_date, p.end_date) }),
    check: (p: z.infer<typeof createLeaveRequest>) => (p.end_date < p.start_date ? "The end date is before the start date." : null),
    preview: (p: z.infer<typeof createLeaveRequest>, ctx) => ({
      title: "Create leave request",
      fields: optionalFields([
        ["Employee", refName(ctx.refs, "employee", p.employee_id)], ["Leave type", refName(ctx.refs, "leave_type", p.leave_type_id)],
        ["From", p.start_date], ["To", p.end_date], ["Days", p.days], ["Reason", p.reason],
      ]),
      notes: ["Status: Pending (needs approval)."],
      undo: "Undo deletes the request",
    }),
    executedStatus: () => "pending",
    undo: { kind: "delete", label: "Delete the leave request" },
  },
  {
    name: "approve_leave_request",
    description: "Approve a PENDING leave request. Find it with find_records type leave_request status pending.",
    parameters: leaveDecision,
    anyPermission: ["hr.approve"],
    risk: "medium",
    record: "leave_request",
    pagePath: () => `/hr/leave`,
    statusText: "Preparing the approval…",
    refs: (p: z.infer<typeof leaveDecision>) => [{ type: "leave_request", id: p.leave_request_id }],
    check: (p: z.infer<typeof leaveDecision>, refs) => {
      const s = ref(refs, "leave_request", p.leave_request_id).status;
      return s === "pending" ? null : `This leave request is already ${s}; only pending requests can be approved.`;
    },
    preview: (p: z.infer<typeof leaveDecision>, ctx) => leavePreview("Approve leave request", p.leave_request_id, ctx),
    executedStatus: () => "approved",
    undo: { kind: "restore_status", label: "Set the request back to Pending" },
  },
  {
    name: "reject_leave_request",
    description: "Reject a PENDING leave request. Find it with find_records type leave_request status pending.",
    parameters: leaveDecision,
    anyPermission: ["hr.approve"],
    risk: "medium",
    record: "leave_request",
    pagePath: () => `/hr/leave`,
    statusText: "Preparing the rejection…",
    refs: (p: z.infer<typeof leaveDecision>) => [{ type: "leave_request", id: p.leave_request_id }],
    check: (p: z.infer<typeof leaveDecision>, refs) => {
      const s = ref(refs, "leave_request", p.leave_request_id).status;
      return s === "pending" ? null : `This leave request is already ${s}; only pending requests can be rejected.`;
    },
    preview: (p: z.infer<typeof leaveDecision>, ctx) => leavePreview("Reject leave request", p.leave_request_id, ctx),
    executedStatus: () => "rejected",
    undo: { kind: "restore_status", label: "Set the request back to Pending" },
  },
  {
    name: "create_task",
    description: "Create a project task (status To do). Optionally link a project and assign an employee (find them with find_records).",
    parameters: createTask,
    anyPermission: ["projects.create"],
    risk: "low",
    record: "task",
    pagePath: () => `/projects/tasks`,
    statusText: "Preparing the task…",
    refs: (p: z.infer<typeof createTask>) => [
      ...(p.project_id ? [{ type: "project" as const, id: p.project_id }] : []),
      ...(p.assigned_employee_id ? [{ type: "employee" as const, id: p.assigned_employee_id }] : []),
    ],
    normalize: (p: z.infer<typeof createTask>) => ({ ...p, priority: p.priority ?? "medium" }),
    preview: (p: z.infer<typeof createTask>, ctx) => ({
      title: "Create task",
      fields: optionalFields([
        ["Title", p.title], ["Priority", label(p.priority ?? "medium")], ["Due date", p.due_date],
        ["Project", refName(ctx.refs, "project", p.project_id) || undefined],
        ["Assigned to", refName(ctx.refs, "employee", p.assigned_employee_id) || undefined],
        ["Description", p.description],
      ]),
      notes: [],
      undo: "Undo deletes the task",
    }),
    executedStatus: () => "to_do",
    undo: { kind: "delete", label: "Delete the task" },
  },
  {
    name: "create_product",
    description: "Create a product or service in inventory. Ask for the selling price if it is missing.",
    parameters: createProduct,
    anyPermission: ["inventory.create"],
    risk: "low",
    record: "product",
    pagePath: (id) => `/inventory/products/${id}`,
    statusText: "Preparing the product…",
    refs: () => [],
    normalize: (p: z.infer<typeof createProduct>) => ({
      ...p,
      cost_price: p.cost_price ?? 0,
      product_type: p.product_type ?? "goods",
      unit_of_measure: p.unit_of_measure ?? "pcs",
      reorder_level: p.reorder_level ?? 0,
    }),
    preview: (p: z.infer<typeof createProduct>, ctx) => ({
      title: "Create product",
      fields: optionalFields([
        ["Name", p.name], ["Type", label(p.product_type ?? "goods")], ["Selling price", formatMoney(p.selling_price, ctx.currency)],
        ["Cost price", formatMoney(p.cost_price ?? 0, ctx.currency)], ["Unit", p.unit_of_measure], ["Reorder level", p.reorder_level],
        ["SKU", p.sku ?? "automatic"], ["Description", p.description],
      ]),
      notes: [],
      undo: "Undo deletes the product",
    }),
    undo: { kind: "delete", label: "Delete the product" },
  },
  {
    name: "send_conversation_email",
    description:
      "Send an email through Softoras Conversations (Resend). Needs to, contact name, subject and message. Optional attach_invoice_id attaches that invoice as a PDF (Softoras builds the file; never invent URLs or bytes). Soft AI never records or takes payments.",
    parameters: sendConversationEmail,
    anyPermission: ["crm.create", "sales.create"],
    risk: "high",
    record: "inbox_message",
    pagePath: () => `/conversations`,
    statusText: "Preparing the email…",
    refs: (p: z.infer<typeof sendConversationEmail>) => [
      ...(p.conversation_id ? [{ type: "inbox_conversation" as const, id: p.conversation_id }] : []),
      ...(p.attach_invoice_id ? [{ type: "invoice" as const, id: p.attach_invoice_id }] : []),
    ],
    check: (p: z.infer<typeof sendConversationEmail>, refs) => {
      if (!p.attach_invoice_id) return null;
      const inv = ref(refs, "invoice", p.attach_invoice_id);
      if (!inv?.id && !inv?.number && !inv?.name) {
        return "Invoice not found in this company. Use find_records type invoice first.";
      }
      return null;
    },
    preview: (p: z.infer<typeof sendConversationEmail>, ctx) => ({
      title: "Send email",
      fields: optionalFields([
        ["To", p.to],
        ["Contact", p.contact_name],
        ["Subject", p.subject],
        ["Message", p.message.length > 280 ? `${p.message.slice(0, 277)}…` : p.message],
        ["Thread", p.conversation_id ? "Existing conversation" : "New conversation"],
        [
          "Attachment",
          p.attach_invoice_id
            ? `Invoice PDF (${refName(ctx.refs, "invoice", p.attach_invoice_id) || p.attach_invoice_id})`
            : undefined,
        ],
      ]),
      notes: [
        "Sends through Conversations. Soft AI cannot process payments.",
        ...(p.attach_invoice_id ? ["Softoras will generate the invoice PDF and attach it (no file upload from the AI)."] : []),
      ],
      undo: null,
    }),
    undo: null,
  },
  {
    name: "create_and_post_stock_adjustment",
    description:
      "Create a CONFIRMED stock adjustment that updates live warehouse quantities. Find warehouse and products with find_records first. Prefer quantity_after (new on-hand). Soft AI cannot record payments.",
    parameters: createAndPostStockAdjustment,
    anyPermission: ["inventory.create", "inventory.edit"],
    risk: "high",
    record: "stock_adjustment",
    pagePath: (id) => `/inventory/adjustments/${id}`,
    statusText: "Preparing the stock adjustment…",
    refs: (p: z.infer<typeof createAndPostStockAdjustment>) => [
      { type: "warehouse", id: p.warehouse_id },
      ...p.items.map((i) => ({ type: "product" as const, id: i.product_id })),
    ],
    normalize: (p: z.infer<typeof createAndPostStockAdjustment>) => ({
      ...p,
      reason: p.reason ?? "Soft AI stock adjustment",
      items: p.items.map((i) => ({
        ...i,
        quantity_before: i.quantity_before ?? 0,
        unit_cost: i.unit_cost ?? 0,
      })),
    }),
    preview: (p: z.infer<typeof createAndPostStockAdjustment>, ctx) => ({
      title: "Post stock adjustment",
      fields: optionalFields([
        ["Warehouse", refName(ctx.refs, "warehouse", p.warehouse_id)],
        ["Reason", p.reason ?? "Soft AI stock adjustment"],
        ["Notes", p.notes],
      ]),
      lines: p.items.map((i) => ({
        description: refName(ctx.refs, "product", i.product_id) || i.product_id,
        quantity: i.quantity_after,
        unitPrice: String(i.quantity_before ?? 0),
        total: String(i.quantity_after),
      })),
      notes: ["Status: Confirmed — live stock quantities will change. This cannot be undone from Soft AI."],
      undo: null,
    }),
    executedStatus: () => "confirmed",
    undo: null,
  },
  {
    name: "post_invoice",
    description:
      "Post a DRAFT customer invoice to the accounts (status Sent). Find it with find_records type invoice status draft. Soft AI cannot take or record payments.",
    parameters: postInvoice,
    anyPermission: ["sales.edit", "sales.create"],
    risk: "high",
    record: "invoice",
    pagePath: (id) => `/sales/invoices/${id}`,
    statusText: "Preparing to post the invoice…",
    refs: (p: z.infer<typeof postInvoice>) => [{ type: "invoice", id: p.invoice_id }],
    check: (p: z.infer<typeof postInvoice>, refs) => {
      const s = ref(refs, "invoice", p.invoice_id).status;
      return s === "draft" ? null : `This invoice is already ${s}; only draft invoices can be posted.`;
    },
    preview: (p: z.infer<typeof postInvoice>, ctx) => {
      const inv = ref(ctx.refs, "invoice", p.invoice_id);
      return {
        title: "Post invoice",
        fields: optionalFields([
          ["Invoice", inv.number ?? inv.name],
          ["Status", `${label(String(inv.status))} → Sent`],
          ["Total", inv.total != null ? formatMoney(Number(inv.total), ctx.currency) : undefined],
        ]),
        notes: ["Posts the invoice to the accounts. Soft AI still cannot record a customer payment."],
        undo: null,
      };
    },
    executedStatus: () => "sent",
    undo: null,
  },
  {
    name: "post_purchase_order",
    description:
      "Confirm a DRAFT purchase order (status Confirmed). Find it with find_records type purchase_order status draft.",
    parameters: postPurchaseOrder,
    anyPermission: ["purchases.edit", "purchases.create"],
    risk: "high",
    record: "purchase_order",
    pagePath: (id) => `/purchasing/orders/${id}`,
    statusText: "Preparing to confirm the purchase order…",
    refs: (p: z.infer<typeof postPurchaseOrder>) => [{ type: "purchase_order", id: p.purchase_order_id }],
    check: (p: z.infer<typeof postPurchaseOrder>, refs) => {
      const s = ref(refs, "purchase_order", p.purchase_order_id).status;
      return s === "draft" ? null : `This purchase order is already ${s}; only drafts can be confirmed.`;
    },
    preview: (p: z.infer<typeof postPurchaseOrder>, ctx) => {
      const po = ref(ctx.refs, "purchase_order", p.purchase_order_id);
      return {
        title: "Confirm purchase order",
        fields: optionalFields([
          ["Order", po.number ?? po.name],
          ["Status", `${label(String(po.status))} → Confirmed`],
          ["Total", po.total != null ? formatMoney(Number(po.total), ctx.currency) : undefined],
        ]),
        notes: ["Marks the purchase order as confirmed. Soft AI cannot pay the vendor."],
        undo: null,
      };
    },
    executedStatus: () => "confirmed",
    undo: null,
  },
  {
    name: "delete_record",
    description:
      "Delete a record Soft AI is allowed to remove: customer, lead, product, draft invoice/quotation/PO, pending expense, or task. Find the id with find_records first. Soft AI cannot delete posted accounting documents.",
    parameters: deleteRecord,
    anyPermission: ["crm.edit", "sales.edit", "purchases.edit", "inventory.edit", "accounting.edit", "projects.edit"],
    permissionsFor: (p: z.infer<typeof deleteRecord>) => DELETE_PERMISSIONS[p.record_type] ?? ["__never__"],
    risk: "high",
    // Kind is decided at runtime from params; result() uses recordKindFor().
    record: "product",
    pagePath: () => `/`,
    statusText: "Preparing the delete…",
    refs: (p: z.infer<typeof deleteRecord>) => [{ type: p.record_type as RefType, id: p.record_id }],
    check: (p: z.infer<typeof deleteRecord>, refs) => {
      const info = ref(refs, p.record_type as RefType, p.record_id);
      const s = info.status;
      if (p.record_type === "invoice" || p.record_type === "quotation" || p.record_type === "purchase_order") {
        if (s && s !== "draft") return `Only draft ${label(p.record_type)}s can be deleted (this one is ${s}).`;
      }
      if (p.record_type === "expense" && s && s !== "pending") {
        return `Only pending expenses can be deleted (this one is ${s}).`;
      }
      return null;
    },
    preview: (p: z.infer<typeof deleteRecord>, ctx) => {
      const info = ref(ctx.refs, p.record_type as RefType, p.record_id);
      const name = String(info.name ?? info.number ?? p.record_id);
      return {
        title: `Delete ${label(p.record_type)}`,
        fields: optionalFields([["Type", label(p.record_type)], ["Record", name], ["Status", info.status ? String(info.status) : undefined]]),
        notes: ["This permanently removes the record (or soft-deletes it). It cannot be undone from Soft AI."],
        undo: null,
      };
    },
    undo: null,
  },
  {
    name: "update_theme_or_branding",
    description:
      "Apply a SaaS Configurator color theme preset to this company (for example ocean-blue). Does not change payments or billing.",
    parameters: updateThemeOrBranding,
    anyPermission: ["settings.edit"],
    risk: "high",
    record: "company_theme",
    pagePath: () => `/settings/saas`,
    statusText: "Preparing the theme change…",
    refs: () => [],
    preview: (p: z.infer<typeof updateThemeOrBranding>) => ({
      title: "Change system theme",
      fields: optionalFields([["Theme", label(p.theme_id)]]),
      notes: ["Applies the preset in SaaS Configurator for this company."],
      undo: null,
    }),
    executedStatus: (p: z.infer<typeof updateThemeOrBranding>) => p.theme_id,
    undo: null,
  },
  {
    name: "approve_expense",
    description:
      "Approve a PENDING expense (posts it to the accounts). Find it with find_records type expense status pending. Soft AI still cannot record customer payments. Note: approving may reduce cash/bank when the expense has a payment method set.",
    parameters: approveExpense,
    // Matches ERP expenseService + erp_post_document (approve action).
    anyPermission: ["accounting.approve"],
    risk: "high",
    record: "expense",
    pagePath: (id) => `/accounting/expenses/${id}`,
    statusText: "Preparing expense approval…",
    refs: (p: z.infer<typeof approveExpense>) => [{ type: "expense", id: p.expense_id }],
    check: (p: z.infer<typeof approveExpense>, refs) => {
      const e = ref(refs, "expense", p.expense_id);
      if (e.status !== "pending") return `This expense is already ${e.status}; only pending expenses can be approved.`;
      const method = String(e.payment_method ?? "cash");
      if (method === "cash" && !e.cash_account_id) return "This expense has no cash account; set one in Accounting before approving.";
      if ((method === "bank" || method === "card" || method === "cheque") && !e.bank_account_id) {
        return "This expense has no bank account; set one in Accounting before approving.";
      }
      return null;
    },
    preview: (p: z.infer<typeof approveExpense>, ctx) => {
      const e = ref(ctx.refs, "expense", p.expense_id);
      return {
        title: "Approve expense",
        fields: optionalFields([
          ["Expense", e.number ?? e.name],
          ["Description", e.description],
          ["Total", e.total != null ? formatMoney(Number(e.total), ctx.currency) : undefined],
          ["Status", "Pending → Approved"],
        ]),
        notes: [
          "Posts the expense to the accounts. If cash/bank is set on the expense, that balance is reduced (ERP posting). Soft AI still cannot take card payments or record customer receipts.",
        ],
        undo: null,
      };
    },
    executedStatus: () => "approved",
    undo: null,
  },
  {
    name: "create_and_post_journal_entry",
    description:
      "Create and POST a balanced JOURNAL voucher (not a payment or receipt voucher). Find accounts with find_records type account. Soft AI cannot record payments.",
    parameters: createAndPostJournalEntry,
    anyPermission: ["accounting.create", "accounting.edit"],
    risk: "high",
    record: "journal_entry",
    pagePath: (id) => `/accounting/journals/${id}`,
    statusText: "Preparing the journal entry…",
    refs: (p: z.infer<typeof createAndPostJournalEntry>) => p.lines.map((l) => ({ type: "account" as const, id: l.account_id })),
    normalize: (p: z.infer<typeof createAndPostJournalEntry>, today) => ({
      ...p,
      entry_date: p.entry_date ?? today,
      lines: p.lines.map((l) => ({
        ...l,
        debit: l.debit ?? 0,
        credit: l.credit ?? 0,
      })),
    }),
    check: (p: z.infer<typeof createAndPostJournalEntry>) => {
      const lines = p.lines.map((l) => ({ debit: l.debit ?? 0, credit: l.credit ?? 0 }));
      for (const l of lines) {
        if (l.debit > 0 && l.credit > 0) return "Each line must be either a debit or a credit, not both.";
        if (l.debit <= 0 && l.credit <= 0) return "Each line needs a debit or a credit amount.";
      }
      const debit = lines.reduce((s, l) => s + l.debit, 0);
      const credit = lines.reduce((s, l) => s + l.credit, 0);
      if (Math.abs(debit - credit) >= 0.01) return `Debits (${debit}) and credits (${credit}) must balance.`;
      return null;
    },
    preview: (p: z.infer<typeof createAndPostJournalEntry>, ctx) => {
      const debit = p.lines.reduce((s, l) => s + (l.debit ?? 0), 0);
      return {
        title: "Post journal entry",
        fields: optionalFields([["Date", p.entry_date], ["Description", p.description]]),
        lines: p.lines.map((l) => ({
          description: refName(ctx.refs, "account", l.account_id) || l.account_id,
          quantity: 1,
          unitPrice: formatMoney(l.debit ?? 0, ctx.currency),
          total: formatMoney(l.credit ?? 0, ctx.currency),
        })),
        totals: [
          { label: "Total debit", value: formatMoney(debit, ctx.currency) },
          { label: "Total credit", value: formatMoney(p.lines.reduce((s, l) => s + (l.credit ?? 0), 0), ctx.currency) },
        ],
        notes: ["Posted journal voucher only (not a payment/receipt). Soft AI cannot record payments."],
        undo: null,
      };
    },
    executedStatus: () => "posted",
    undo: null,
  },
  {
    name: "create_draft_vendor_bill",
    description: "Create a DRAFT vendor bill. Find vendor (and products) with find_records. Soft AI cannot pay the vendor.",
    parameters: createDraftVendorBill,
    anyPermission: ["purchases.create"],
    risk: "medium",
    record: "vendor_bill",
    pagePath: (id) => `/purchasing/bills/${id}`,
    statusText: "Preparing the vendor bill…",
    refs: (p: z.infer<typeof createDraftVendorBill>) => [
      { type: "vendor", id: p.vendor_id },
      ...(p.purchase_order_id ? [{ type: "purchase_order" as const, id: p.purchase_order_id }] : []),
      ...lineRefs(p.items),
    ],
    normalize: (p: z.infer<typeof createDraftVendorBill>, today, refs) => ({
      ...p,
      bill_date: p.bill_date ?? today,
      items: withDescriptions(p.items, refs),
    }),
    check: (p: z.infer<typeof createDraftVendorBill>) => missingDescription(p.items),
    preview: (p: z.infer<typeof createDraftVendorBill>, ctx) => ({
      title: "Create draft vendor bill",
      fields: optionalFields([
        ["Vendor", refName(ctx.refs, "vendor", p.vendor_id)],
        ["PO", p.purchase_order_id ? refName(ctx.refs, "purchase_order", p.purchase_order_id) : undefined],
        ["Bill date", p.bill_date],
        ["Due date", p.due_date],
        ["Notes", p.notes],
      ]),
      ...linePreview(p.items, ctx.currency),
      notes: ["Saved as draft: not posted. Soft AI cannot pay the vendor."],
      undo: DRAFT_UNDO,
    }),
    executedStatus: () => "draft",
    undo: { kind: "delete", label: "Delete the draft vendor bill" },
  },
  {
    name: "post_vendor_bill",
    description:
      "Post a DRAFT vendor bill to the accounts (status Sent). Three-way match must pass. Soft AI cannot pay the vendor.",
    parameters: postVendorBill,
    anyPermission: ["purchases.edit"],
    risk: "high",
    record: "vendor_bill",
    pagePath: (id) => `/purchasing/bills/${id}`,
    statusText: "Preparing to post the vendor bill…",
    refs: (p: z.infer<typeof postVendorBill>) => [{ type: "vendor_bill", id: p.vendor_bill_id }],
    check: (p: z.infer<typeof postVendorBill>, refs) => {
      const s = ref(refs, "vendor_bill", p.vendor_bill_id).status;
      return s === "draft" ? null : `This vendor bill is already ${s}; only drafts can be posted.`;
    },
    preview: (p: z.infer<typeof postVendorBill>, ctx) => {
      const b = ref(ctx.refs, "vendor_bill", p.vendor_bill_id);
      return {
        title: "Post vendor bill",
        fields: optionalFields([
          ["Bill", b.number ?? b.name],
          ["Status", `${label(String(b.status))} → Sent`],
          ["Total", b.total != null ? formatMoney(Number(b.total), ctx.currency) : undefined],
        ]),
        notes: ["Posts the bill to the accounts. Soft AI cannot record a vendor payment."],
        undo: null,
      };
    },
    executedStatus: () => "sent",
    undo: null,
  },
  {
    name: "create_goods_receipt_from_po",
    description: "Create a DRAFT goods receipt (GRN) from a purchase order. Confirm separately to update stock.",
    parameters: createGoodsReceiptFromPo,
    anyPermission: ["purchases.create"],
    risk: "medium",
    record: "goods_receipt",
    pagePath: (id) => `/purchasing/receipts/${id}`,
    statusText: "Preparing the goods receipt…",
    refs: (p: z.infer<typeof createGoodsReceiptFromPo>) => [{ type: "purchase_order", id: p.purchase_order_id }],
    preview: (p: z.infer<typeof createGoodsReceiptFromPo>, ctx) => ({
      title: "Create goods receipt",
      fields: optionalFields([["Purchase order", refName(ctx.refs, "purchase_order", p.purchase_order_id)]]),
      notes: ["Saved as draft. Confirm the receipt to apply stock."],
      undo: DRAFT_UNDO,
    }),
    executedStatus: () => "draft",
    undo: { kind: "delete", label: "Delete the draft goods receipt" },
  },
  {
    name: "confirm_goods_receipt",
    description: "Confirm a DRAFT goods receipt — applies stock into the warehouse and updates the PO.",
    parameters: confirmGoodsReceipt,
    anyPermission: ["purchases.approve"],
    risk: "high",
    record: "goods_receipt",
    pagePath: (id) => `/purchasing/receipts/${id}`,
    statusText: "Preparing to confirm the goods receipt…",
    refs: (p: z.infer<typeof confirmGoodsReceipt>) => [{ type: "goods_receipt", id: p.goods_receipt_id }],
    check: (p: z.infer<typeof confirmGoodsReceipt>, refs) => {
      const s = ref(refs, "goods_receipt", p.goods_receipt_id).status;
      return s === "draft" || s === "confirmed" ? null : `Cannot confirm a goods receipt in status ${s}.`;
    },
    preview: (p: z.infer<typeof confirmGoodsReceipt>, ctx) => {
      const g = ref(ctx.refs, "goods_receipt", p.goods_receipt_id);
      return {
        title: "Confirm goods receipt",
        fields: optionalFields([["Receipt", g.number ?? g.name], ["Status", `${label(String(g.status))} → Confirmed`]]),
        notes: ["Applies stock quantities. Soft AI cannot pay the vendor."],
        undo: null,
      };
    },
    executedStatus: () => "confirmed",
    undo: null,
  },
  {
    name: "create_production_order",
    description:
      "Create a DRAFT production order. Provide bom_id (materials loaded from BOM) or materials[]. Soft AI cannot process payments.",
    parameters: createProductionOrder,
    anyPermission: ["inventory.create", "inventory.edit"],
    risk: "medium",
    record: "production_order",
    pagePath: (id) => `/manufacturing/orders/${id}`,
    statusText: "Preparing the production order…",
    refs: (p: z.infer<typeof createProductionOrder>) => [
      { type: "product", id: p.product_id },
      ...((p.materials ?? []).map((m) => ({ type: "product" as const, id: m.raw_material_id })) || []),
    ],
    check: (p: z.infer<typeof createProductionOrder>) => {
      if (!p.bom_id && (!p.materials || p.materials.length === 0)) {
        return "Provide bom_id or at least one materials line.";
      }
      return null;
    },
    preview: (p: z.infer<typeof createProductionOrder>, ctx) => ({
      title: "Create production order",
      fields: optionalFields([
        ["Product", refName(ctx.refs, "product", p.product_id)],
        ["Planned qty", p.planned_quantity],
        ["BOM", p.bom_id ? "from BOM" : "manual materials"],
        ["Notes", p.notes],
      ]),
      notes: ["Saved as draft. Confirm / start / complete with update_production_order_status."],
      undo: DRAFT_UNDO,
    }),
    executedStatus: () => "draft",
    undo: { kind: "delete", label: "Delete the draft production order" },
  },
  {
    name: "update_production_order_status",
    description:
      "Move a production order to confirmed, in_progress, or completed. Completing applies stock (consume materials / produce FG).",
    parameters: updateProductionOrderStatus,
    anyPermission: ["inventory.edit", "inventory.create"],
    risk: "high",
    record: "production_order",
    pagePath: (id) => `/manufacturing/orders/${id}`,
    statusText: "Preparing the production status change…",
    refs: (p: z.infer<typeof updateProductionOrderStatus>) => [{ type: "production_order", id: p.production_order_id }],
    check: (p: z.infer<typeof updateProductionOrderStatus>, refs) => {
      const s = String(ref(refs, "production_order", p.production_order_id).status ?? "");
      if (s === "completed" || s === "cancelled") return `This production order is already ${s}.`;
      return null;
    },
    preview: (p: z.infer<typeof updateProductionOrderStatus>, ctx) => {
      const o = ref(ctx.refs, "production_order", p.production_order_id);
      return {
        title: "Update production order",
        fields: optionalFields([
          ["Order", o.number ?? o.name],
          ["Status", `${label(String(o.status))} → ${label(p.status)}`],
          ["Produced qty", p.produced_quantity],
        ]),
        notes: p.status === "completed" ? ["Completing applies inventory movements."] : [],
        undo: null,
      };
    },
    executedStatus: (p: z.infer<typeof updateProductionOrderStatus>) => p.status,
    undo: null,
  },
  {
    name: "create_calendar_event",
    description: "Create a calendar event (title, start, end). Soft AI cannot process payments.",
    parameters: createCalendarEvent,
    anyPermission: ["crm.create", "projects.create"],
    risk: "low",
    record: "calendar_event",
    pagePath: () => `/calendar`,
    statusText: "Preparing the calendar event…",
    refs: () => [],
    check: (p: z.infer<typeof createCalendarEvent>) =>
      p.end_time < p.start_time ? "The end time is before the start time." : null,
    preview: (p: z.infer<typeof createCalendarEvent>) => ({
      title: "Create calendar event",
      fields: optionalFields([
        ["Title", p.title],
        ["Start", p.start_time],
        ["End", p.end_time],
        ["Location", p.location],
        ["All day", p.all_day ? "Yes" : undefined],
      ]),
      notes: [],
      undo: "Undo deletes the event",
    }),
    undo: { kind: "delete", label: "Delete the event" },
  },
  {
    name: "update_calendar_event",
    description: "Update an existing calendar event. Find it with find_records type calendar_event.",
    parameters: updateCalendarEvent,
    anyPermission: ["crm.edit", "projects.edit", "crm.create", "projects.create"],
    risk: "medium",
    record: "calendar_event",
    pagePath: () => `/calendar`,
    statusText: "Preparing the calendar update…",
    refs: (p: z.infer<typeof updateCalendarEvent>) => [{ type: "calendar_event", id: p.calendar_event_id }],
    preview: (p: z.infer<typeof updateCalendarEvent>, ctx) => ({
      title: "Update calendar event",
      fields: optionalFields([
        ["Event", refName(ctx.refs, "calendar_event", p.calendar_event_id)],
        ["Title", p.title],
        ["Start", p.start_time],
        ["End", p.end_time],
        ["Location", p.location],
      ]),
      notes: [],
      undo: null,
    }),
    undo: null,
  },
  {
    name: "delete_calendar_event",
    description: "Delete (soft-delete) a calendar event.",
    parameters: deleteCalendarEvent,
    anyPermission: ["crm.edit", "projects.edit"],
    risk: "high",
    record: "calendar_event",
    pagePath: () => `/calendar`,
    statusText: "Preparing to delete the event…",
    refs: (p: z.infer<typeof deleteCalendarEvent>) => [{ type: "calendar_event", id: p.calendar_event_id }],
    preview: (p: z.infer<typeof deleteCalendarEvent>, ctx) => ({
      title: "Delete calendar event",
      fields: optionalFields([["Event", refName(ctx.refs, "calendar_event", p.calendar_event_id)]]),
      notes: ["Cannot be undone from Soft AI."],
      undo: null,
    }),
    undo: null,
  },
  // ---- Phase 3: Conversations note, tasks/projects, attendance ----
  {
    name: "add_conversation_note",
    description:
      "Save an internal note on a Conversations thread (not sent to the contact). Find the thread with find_records type inbox_conversation.",
    parameters: addConversationNote,
    anyPermission: ["crm.create", "crm.edit"],
    risk: "low",
    record: "inbox_message",
    pagePath: () => `/conversations`,
    statusText: "Preparing the conversation note…",
    refs: (p: z.infer<typeof addConversationNote>) => [{ type: "inbox_conversation", id: p.conversation_id }],
    preview: (p: z.infer<typeof addConversationNote>, ctx) => ({
      title: "Add conversation note",
      fields: optionalFields([
        ["Conversation", refName(ctx.refs, "inbox_conversation", p.conversation_id)],
        ["Note", p.note.length > 280 ? `${p.note.slice(0, 277)}…` : p.note],
      ]),
      notes: ["Internal only — not emailed or texted to the contact."],
      undo: "Undo deletes the note",
    }),
    undo: { kind: "delete", label: "Delete the note" },
  },
  {
    name: "update_task_status",
    description: "Change a task status (to_do, in_progress, review, completed). Find it with find_records type task.",
    parameters: updateTaskStatus,
    anyPermission: ["projects.edit"],
    risk: "low",
    record: "task",
    pagePath: () => `/projects/tasks`,
    statusText: "Preparing the task status change…",
    refs: (p: z.infer<typeof updateTaskStatus>) => [{ type: "task", id: p.task_id }],
    check: (p: z.infer<typeof updateTaskStatus>, refs) =>
      ref(refs, "task", p.task_id).status === p.status ? `The task is already "${p.status}".` : null,
    preview: (p: z.infer<typeof updateTaskStatus>, ctx) => {
      const t = ref(ctx.refs, "task", p.task_id);
      return {
        title: "Update task status",
        fields: optionalFields([
          ["Task", t.name],
          ["From", t.status],
          ["To", label(p.status)],
        ]),
        notes: [],
        undo: "Undo restores the previous status",
      };
    },
    executedStatus: (p: z.infer<typeof updateTaskStatus>) => p.status,
    undo: { kind: "restore_status", label: "Restore previous task status" },
  },
  {
    name: "update_task",
    description:
      "Update a task title, status, priority, due date and/or assignee. Find the task and employee with find_records. Soft AI cannot process payments.",
    parameters: updateTask,
    anyPermission: ["projects.edit"],
    risk: "medium",
    record: "task",
    pagePath: () => `/projects/tasks`,
    statusText: "Preparing the task update…",
    refs: (p: z.infer<typeof updateTask>) => [
      { type: "task", id: p.task_id },
      ...(p.assigned_employee_id ? [{ type: "employee" as const, id: p.assigned_employee_id }] : []),
    ],
    check: (p: z.infer<typeof updateTask>) => {
      if (!p.title && !p.status && !p.priority && !p.due_date && !p.assigned_employee_id) {
        return "Provide at least one field to change (title, status, priority, due_date, assigned_employee_id).";
      }
      return null;
    },
    preview: (p: z.infer<typeof updateTask>, ctx) => ({
      title: "Update task",
      fields: optionalFields([
        ["Task", refName(ctx.refs, "task", p.task_id)],
        ["Title", p.title],
        ["Status", p.status ? label(p.status) : undefined],
        ["Priority", p.priority ? label(p.priority) : undefined],
        ["Due date", p.due_date],
        ["Assignee", p.assigned_employee_id ? refName(ctx.refs, "employee", p.assigned_employee_id) : undefined],
      ]),
      notes: [],
      undo: null,
    }),
    undo: null,
  },
  {
    name: "update_project_status",
    description: "Change a project status (planning, active, on_hold, completed, cancelled). Find it with find_records type project.",
    parameters: updateProjectStatus,
    anyPermission: ["projects.edit"],
    risk: "medium",
    record: "project",
    pagePath: (id) => `/projects/${id}`,
    statusText: "Preparing the project status change…",
    refs: (p: z.infer<typeof updateProjectStatus>) => [{ type: "project", id: p.project_id }],
    check: (p: z.infer<typeof updateProjectStatus>, refs) =>
      ref(refs, "project", p.project_id).status === p.status ? `The project is already "${p.status}".` : null,
    preview: (p: z.infer<typeof updateProjectStatus>, ctx) => {
      const proj = ref(ctx.refs, "project", p.project_id);
      return {
        title: "Update project status",
        fields: optionalFields([
          ["Project", proj.name ?? proj.number],
          ["From", proj.status],
          ["To", label(p.status)],
        ]),
        notes: [],
        undo: "Undo restores the previous status",
      };
    },
    executedStatus: (p: z.infer<typeof updateProjectStatus>) => p.status,
    undo: { kind: "restore_status", label: "Restore previous project status" },
  },
  {
    name: "mark_attendance",
    description:
      "Mark one employee's attendance for a date (present, absent, late, half_day, leave). Manual override — Soft AI cannot clock in via GPS/selfie.",
    parameters: markAttendance,
    anyPermission: ["hr.edit", "hr.create"],
    risk: "medium",
    record: "attendance",
    pagePath: () => `/hr/attendance`,
    statusText: "Preparing attendance…",
    refs: (p: z.infer<typeof markAttendance>) => [{ type: "employee", id: p.employee_id }],
    normalize: (p: z.infer<typeof markAttendance>, today) => ({
      ...p,
      attendance_date: p.attendance_date ?? today,
    }),
    preview: (p: z.infer<typeof markAttendance>, ctx) => ({
      title: "Mark attendance",
      fields: optionalFields([
        ["Employee", refName(ctx.refs, "employee", p.employee_id)],
        ["Date", p.attendance_date],
        ["Status", label(p.status)],
        ["Notes", p.notes],
      ]),
      notes: ["Saved as a manual override in HR attendance."],
      undo: null,
    }),
    undo: null,
  },
];

function leavePreview(title: string, id: string, ctx: PreviewContext): ActionPreview {
  const l = ref(ctx.refs, "leave_request", id);
  return {
    title,
    fields: optionalFields([["Employee", l.name], ["Leave type", l.leave_type], ["From", l.start_date], ["To", l.end_date], ["Days", l.days]]),
    notes: [],
    undo: "Undo sets it back to Pending",
  };
}

const BY_NAME = new Map(ACTIONS.map((a) => [a.name, a]));

export function getAction(name: string): ActionDefinition | undefined {
  return BY_NAME.get(name);
}

/** The actions this member may propose (owners/admins: all). */
export function actionsFor(member: MemberContext): ActionDefinition[] {
  return ACTIONS.filter((a) => a.anyPermission.some((p) => can(member, p)));
}

/** Whether the member may run this action (optionally with parsed params for permissionsFor). */
export function memberCanRun(
  member: MemberContext,
  action: ActionDefinition,
  params?: Record<string, unknown>,
): boolean {
  const required =
    params && action.permissionsFor
      ? action.permissionsFor(params)
      : action.anyPermission;
  if (required.includes("__never__")) return false;
  return required.some((p) => {
    try {
      return can(member, p);
    } catch {
      return false;
    }
  });
}
