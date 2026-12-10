import { describe, expect, it } from "vitest";
import { needsConfirmation, PAYMENT_ACTION_NAMES } from "../../src/actions/service.js";
import { getAction, ACTIONS, memberCanRun, DELETE_PERMISSIONS } from "../../src/actions/registry.js";
import type { MemberContext } from "../../src/auth/member-context.js";

function member(perms: string[]): MemberContext {
  return {
    organizationId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
    isOwner: false,
    roleSlug: "custom",
    permissions: new Set(perms),
    parentOrganizationId: null,
  };
}

describe("Allow once / always confirmation rules", () => {
  const emptyTurn = { proposals: [], usedReadTools: false };

  it("low risk alone can skip Confirm", () => {
    expect(needsConfirmation({ ...emptyTurn, proposals: [{} as never] }, "low")).toBe(false);
  });

  it("medium and high always need Confirm without a grant", () => {
    expect(needsConfirmation({ ...emptyTurn, proposals: [{} as never] }, "medium")).toBe(true);
    expect(needsConfirmation({ ...emptyTurn, proposals: [{} as never] }, "high")).toBe(true);
  });

  it("chat-scoped Allow always skips Confirm for that action", () => {
    expect(needsConfirmation({ ...emptyTurn, proposals: [{} as never] }, "high", true)).toBe(false);
    expect(needsConfirmation({ ...emptyTurn, proposals: [{} as never] }, "medium", true)).toBe(false);
  });

  it("without a grant, high risk still needs Confirm even alone", () => {
    expect(needsConfirmation({ ...emptyTurn, proposals: [{} as never] }, "high", false)).toBe(true);
  });

  it("payment action names stay blocked forever", () => {
    for (const name of PAYMENT_ACTION_NAMES) {
      expect(getAction(name)).toBeUndefined();
    }
  });

  it("Phase 1 write actions are registered and high risk", () => {
    for (const name of [
      "send_conversation_email",
      "create_and_post_stock_adjustment",
      "post_invoice",
      "post_purchase_order",
      "delete_record",
      "update_theme_or_branding",
    ]) {
      const a = getAction(name);
      expect(a, name).toBeTruthy();
      expect(a!.risk).toBe("high");
    }
    expect(ACTIONS.some((a) => PAYMENT_ACTION_NAMES.has(a.name))).toBe(false);
  });

  it("Phase 2 ops actions are registered", () => {
    for (const name of [
      "approve_expense",
      "create_and_post_journal_entry",
      "create_draft_vendor_bill",
      "post_vendor_bill",
      "create_goods_receipt_from_po",
      "confirm_goods_receipt",
      "create_production_order",
      "update_production_order_status",
      "create_calendar_event",
      "update_calendar_event",
      "delete_calendar_event",
    ]) {
      expect(getAction(name), name).toBeTruthy();
    }
    expect(getAction("approve_expense")!.risk).toBe("high");
    expect(getAction("approve_expense")!.anyPermission).toEqual(["accounting.approve"]);
    expect(getAction("create_and_post_journal_entry")!.risk).toBe("high");
    expect(getAction("confirm_goods_receipt")!.risk).toBe("high");
  });

  it("Phase 3 ops actions are registered", () => {
    for (const name of [
      "add_conversation_note",
      "update_task_status",
      "update_task",
      "update_project_status",
      "mark_attendance",
    ]) {
      expect(getAction(name), name).toBeTruthy();
    }
    expect(getAction("add_conversation_note")!.risk).toBe("low");
    expect(getAction("update_task_status")!.risk).toBe("low");
    expect(getAction("mark_attendance")!.risk).toBe("medium");
    const email = getAction("send_conversation_email")!;
    expect(email.parameters.shape.attach_invoice_id).toBeTruthy();
  });

  it("delete_record requires the module permission for that record type only", () => {
    const del = getAction("delete_record")!;
    const projectsOnly = member(["projects.edit"]);
    expect(memberCanRun(projectsOnly, del)).toBe(true); // tool visible
    expect(memberCanRun(projectsOnly, del, { record_type: "task", record_id: "00000000-0000-4000-8000-000000000099" })).toBe(true);
    expect(memberCanRun(projectsOnly, del, { record_type: "customer", record_id: "00000000-0000-4000-8000-000000000099" })).toBe(false);
    expect(memberCanRun(member(["crm.edit"]), del, { record_type: "invoice", record_id: "00000000-0000-4000-8000-000000000099" })).toBe(false);
    expect(DELETE_PERMISSIONS.invoice).toEqual(["sales.edit"]);
  });

  it("email and theme are not available to view-only roles", () => {
    expect(memberCanRun(member(["crm.view"]), getAction("send_conversation_email")!)).toBe(false);
    expect(memberCanRun(member(["crm.create"]), getAction("send_conversation_email")!)).toBe(true);
    expect(memberCanRun(member(["settings.view"]), getAction("update_theme_or_branding")!)).toBe(false);
    expect(memberCanRun(member(["settings.edit"]), getAction("update_theme_or_branding")!)).toBe(true);
  });
});
