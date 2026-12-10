import type { MemberContext } from "../auth/member-context.js";
import { toolsFor } from "../tools/registry.js";
import { actionsFor } from "../actions/registry.js";

/**
 * "What can you do?" questions. Recognised here; the AI answers them (with the list of what
 * this user's role allows, see capabilitiesContext). Until 17 Nov 2026 this was a fixed,
 * short reply without the AI (Shaheer, 9 Oct); now he wants a full, ChatGPT-like answer.
 */

const ASK_EN =
  /^(?:so\s+)?(?:what\s+(?:can|could)\s+(?:you|u|soft\s*ai)\s+do(?:\s+for\s+(?:me|us))?|what\s+do\s+you\s+do|what\s+are\s+you\s+able\s+to\s+do|how\s+can\s+you\s+help(?:\s+(?:me|us))?|what\s+can\s+i\s+(?:ask|do)(?:\s+(?:you|here|with\s+(?:you|soft\s*ai)))?|help|features|your\s+features|capabilities)$/i;
const ASK_UR =
  /^(?:tum|aap|ap|tm)\s+(?:kya|kia)(?:\s+(?:kya|kia))?\s+(?:kar|kr)\s+(?:sakte|sakty|skte|skty|sakti)\s*(?:ho|hain|hn|hai)?(?:\s+mere\s+liye)?$/i;

export function isCapabilitiesQuestion(text: string): "en" | "ur" | null {
  const t = text.toLowerCase().replace(/[?!.,؟۔]+$/u, "").replace(/\s+/g, " ").trim();
  if (ASK_EN.test(t)) return "en";
  if (ASK_UR.test(t)) return "ur";
  return null;
}

// Short labels for the data tools and actions (only the ones the role allows are shown).
const DATA_LABELS: Record<string, string> = {
  receivables_summary: "money customers owe",
  list_unpaid_invoices: "unpaid invoices",
  sales_summary: "sales",
  find_customers: "customers",
  payables_summary: "bills to pay",
  cash_and_bank_balances: "cash & bank",
  stock_levels: "stock",
  hr_today: "attendance & leave",
  expenses_summary: "expenses",
};
const ACTION_LABELS: Record<string, string> = {
  create_draft_invoice: "draft invoices",
  create_quotation: "quotations",
  create_purchase_order: "purchase orders",
  create_customer: "customers",
  create_lead: "leads",
  update_lead_status: "lead status",
  create_expense: "expenses",
  create_leave_request: "leave requests",
  approve_leave_request: "leave approvals",
  create_task: "tasks",
  create_product: "products",
  send_conversation_email: "emails (Conversations)",
  create_and_post_stock_adjustment: "stock adjustments (post qty)",
  post_invoice: "post invoices",
  post_purchase_order: "confirm purchase orders",
  delete_record: "delete records",
  update_theme_or_branding: "theme / branding",
  approve_expense: "approve expenses",
  create_and_post_journal_entry: "journal entries (post)",
  create_draft_vendor_bill: "draft vendor bills",
  post_vendor_bill: "post vendor bills",
  create_goods_receipt_from_po: "goods receipts (draft)",
  confirm_goods_receipt: "confirm goods receipts",
  create_production_order: "production orders",
  update_production_order_status: "production status",
  create_calendar_event: "calendar events",
  update_calendar_event: "update calendar events",
  delete_calendar_event: "delete calendar events",
  add_conversation_note: "conversation notes",
  update_task_status: "task status",
  update_task: "update tasks",
  update_project_status: "project status",
  mark_attendance: "mark attendance",
};

/**
 * What THIS user can ask Soft AI for (only what their role allows), given to the AI with a
 * "what can you do?" question. The AI then explains it in its own words, with examples
 * (Shaheer, 17 Nov 2026: answer like ChatGPT, not a fixed 4-line list).
 */
export function capabilitiesContext(member: MemberContext, enabled: { tools: boolean; actions: boolean }): string {
  const data = enabled.tools ? [...new Set(toolsFor(member).map((t) => DATA_LABELS[t.name]).filter(Boolean))] : [];
  const actions = enabled.actions ? [...new Set(actionsFor(member).map((a) => ACTION_LABELS[a.name]).filter(Boolean))] : [];
  const lines = [
    "<soft_ai_capabilities>",
    "- Open any Softoras page the user can use (for example: \"open invoices\").",
    "- Explain how to do things in Softoras, step by step, with links to the right pages.",
    data.length
      ? `- Read this company's live numbers and records: ${data.join(", ")}.`
      : "- (This user's role cannot read company numbers through Soft AI.)",
    actions.length
      ? `- Prepare changes for Allow once / Allow always (this chat only), with Undo when available: ${actions.join(", ")}. Never done without their OK (unless they already chose Allow always for that action in this chat).`
      : "- (This user's role cannot prepare changes through Soft AI.)",
    "- General help: write or improve emails, messages and descriptions; maths and calculations; explain business ideas; plan and brainstorm.",
    "- Cannot: take, charge or record payments (card / bank / payment receipts). Guide the user to Billing or Accounting for payments.",
    "</soft_ai_capabilities>",
  ];
  return lines.join("\n");
}
