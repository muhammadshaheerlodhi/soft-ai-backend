-- =====================================================================
-- Soft AI - 115: chat-scoped Allow once/always + Phase 1 record helpers
--
-- conversation_action_grants: when a user picks "Allow always" for an
-- action name in ONE Soft AI chat, later proposals of that same action in
-- that chat can skip the Confirm button (still re-checked on start).
-- Scoped to (conversation_id, user_id, action_name) — never org-wide.
--
-- Also extends find_records / action_refs / record_state for Phase 1 writes
-- (warehouse, draft invoice, draft PO, stock adjustment, inbox message, theme).
-- Safe to re-run.
-- =====================================================================

-- Allow "Allow always" to auto-run high-risk actions in that chat only
-- (panel still re-checks on start; payments stay unregistered).
DO $$
DECLARE
  cname text;
BEGIN
  SELECT conname INTO cname
    FROM pg_constraint
   WHERE conrelid = 'soft_ai.actions'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) ILIKE '%confirmation_required%'
     AND pg_get_constraintdef(oid) ILIKE '%high%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE soft_ai.actions DROP CONSTRAINT %I', cname);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS soft_ai.conversation_action_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES soft_ai.conversations(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL,
  user_id UUID NOT NULL,
  action_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('always')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, user_id, action_name)
);

CREATE INDEX IF NOT EXISTS idx_conversation_action_grants_lookup
  ON soft_ai.conversation_action_grants (conversation_id, user_id, action_name);

ALTER TABLE soft_ai.conversation_action_grants ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON soft_ai.conversation_action_grants FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON soft_ai.conversation_action_grants TO soft_ai_service;

DROP POLICY IF EXISTS soft_ai_service_conversation_action_grants ON soft_ai.conversation_action_grants;
CREATE POLICY soft_ai_service_conversation_action_grants
  ON soft_ai.conversation_action_grants
  FOR ALL
  TO soft_ai_service
  USING (true)
  WITH CHECK (true);

-- ---------- find_records: add warehouse, invoice, purchase_order ----------
CREATE OR REPLACE FUNCTION soft_ai.tool_find_records(p_org UUID, p_user UUID, p_args JSONB DEFAULT '{}')
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = soft_ai, public, pg_temp
AS $$
DECLARE
  v_type  TEXT := p_args->>'type';
  v_q     TEXT := NULLIF(trim(COALESCE(p_args->>'query', '')), '');
  v_like  TEXT;
  v_limit INTEGER := soft_ai._limit(p_args, 10, 20);
  v_perm  TEXT[];
  v_rows  JSONB;
  ctx     RECORD;
BEGIN
  v_perm := CASE v_type
    WHEN 'customer'        THEN ARRAY['crm.view', 'sales.view']
    WHEN 'vendor'          THEN ARRAY['purchases.view', 'accounting.view']
    WHEN 'product'         THEN ARRAY['inventory.view', 'sales.view', 'purchases.view']
    WHEN 'employee'        THEN ARRAY['hr.view']
    WHEN 'leave_type'      THEN ARRAY['hr.view', 'hr.create']
    WHEN 'leave_request'   THEN ARRAY['hr.view']
    WHEN 'lead'            THEN ARRAY['crm.view']
    WHEN 'expense_account' THEN ARRAY['accounting.view', 'accounting.create']
    WHEN 'cash_account'    THEN ARRAY['accounting.view', 'accounting.create']
    WHEN 'bank_account'    THEN ARRAY['accounting.view', 'accounting.create']
    WHEN 'project'         THEN ARRAY['projects.view']
    WHEN 'warehouse'       THEN ARRAY['inventory.view', 'inventory.create', 'inventory.edit']
    WHEN 'invoice'         THEN ARRAY['sales.view', 'sales.edit', 'sales.create']
    WHEN 'purchase_order'  THEN ARRAY['purchases.view', 'purchases.edit', 'purchases.create']
  END;
  IF v_perm IS NULL THEN
    RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = format('unknown record type: %s', COALESCE(v_type, '(none)'));
  END IF;
  SELECT * INTO ctx FROM soft_ai._tool_context(p_org, p_user, v_perm);
  v_like := CASE WHEN v_q IS NULL THEN '%' ELSE soft_ai._like(v_q) END;

  IF v_type = 'customer' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', c.id, 'name', c.name, 'number', c.customer_number, 'email', c.email, 'phone', c.phone) r
        FROM public.customers c
       WHERE c.organization_id = p_org AND c.deleted_at IS NULL
         AND (c.name ILIKE v_like OR c.customer_number ILIKE v_like)
       ORDER BY c.name LIMIT v_limit) x;
  ELSIF v_type = 'vendor' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', v.id, 'name', v.name, 'number', v.vendor_number, 'email', v.email) r
        FROM public.vendors v
       WHERE v.organization_id = p_org AND v.deleted_at IS NULL
         AND (v.name ILIKE v_like OR v.vendor_number ILIKE v_like)
       ORDER BY v.name LIMIT v_limit) x;
  ELSIF v_type = 'product' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku, 'selling_price', p.selling_price,
                                'cost_price', p.cost_price, 'unit', p.unit_of_measure, 'type', p.product_type) r
        FROM public.products p
       WHERE p.organization_id = p_org AND p.deleted_at IS NULL AND p.is_active
         AND (p.name ILIKE v_like OR p.sku ILIKE v_like)
       ORDER BY p.name LIMIT v_limit) x;
  ELSIF v_type = 'employee' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', e.id, 'name', trim(concat_ws(' ', e.first_name, e.last_name)),
                                'number', e.employee_number, 'status', e.status) r
        FROM public.employees e
       WHERE e.organization_id = p_org AND e.deleted_at IS NULL AND e.status <> 'terminated'
         AND (concat_ws(' ', e.first_name, e.last_name) ILIKE v_like OR e.employee_number ILIKE v_like)
       ORDER BY e.first_name, e.last_name LIMIT v_limit) x;
  ELSIF v_type = 'leave_type' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', t.id, 'name', t.name, 'code', t.code, 'is_paid', t.is_paid) r
        FROM public.leave_types t
       WHERE t.organization_id = p_org AND t.deleted_at IS NULL AND t.is_active
         AND (t.name ILIKE v_like OR t.code ILIKE v_like)
       ORDER BY t.name LIMIT v_limit) x;
  ELSIF v_type = 'leave_request' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', l.id, 'employee', trim(concat_ws(' ', e.first_name, e.last_name)),
                                'leave_type', t.name, 'start_date', l.start_date, 'end_date', l.end_date,
                                'days', l.days, 'status', l.status, 'reason', left(l.reason, 200)) r
        FROM public.leave_requests l
        JOIN public.employees e ON e.id = l.employee_id
        LEFT JOIN public.leave_types t ON t.id = l.leave_type_id
       WHERE l.organization_id = p_org
         AND concat_ws(' ', e.first_name, e.last_name) ILIKE v_like
         AND (p_args->>'status' IS NULL OR l.status::text = p_args->>'status')
       ORDER BY l.created_at DESC LIMIT v_limit) x;
  ELSIF v_type = 'lead' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', l.id, 'name', l.contact_name, 'company', l.company_name,
                                'number', l.lead_number, 'status', l.status, 'email', l.email) r
        FROM public.leads l
       WHERE l.organization_id = p_org AND l.deleted_at IS NULL
         AND (l.contact_name ILIKE v_like OR COALESCE(l.company_name, '') ILIKE v_like OR l.lead_number ILIKE v_like)
       ORDER BY l.contact_name LIMIT v_limit) x;
  ELSIF v_type = 'expense_account' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', a.id, 'name', a.code || ' ' || a.name, 'code', a.code) r
        FROM public.accounts a
       WHERE a.organization_id = p_org AND a.deleted_at IS NULL AND a.account_type = 'expense' AND a.is_active
         AND (a.name ILIKE v_like OR a.code ILIKE v_like)
       ORDER BY a.code LIMIT v_limit) x;
  ELSIF v_type = 'cash_account' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', a.id, 'name', a.code || ' ' || a.name, 'code', a.code) r
        FROM public.accounts a
       WHERE a.organization_id = p_org AND a.deleted_at IS NULL AND a.account_type = 'asset' AND a.is_active
         AND (a.name ILIKE v_like OR a.code ILIKE v_like)
       ORDER BY a.code LIMIT v_limit) x;
  ELSIF v_type = 'bank_account' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', b.id, 'name', b.name, 'number', b.account_number) r
        FROM public.bank_accounts b
       WHERE b.organization_id = p_org AND b.deleted_at IS NULL
         AND (b.name ILIKE v_like OR COALESCE(b.account_number, '') ILIKE v_like)
       ORDER BY b.name LIMIT v_limit) x;
  ELSIF v_type = 'project' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', p.id, 'name', p.name, 'status', p.status) r
        FROM public.projects p
       WHERE p.organization_id = p_org AND p.deleted_at IS NULL
         AND p.name ILIKE v_like
       ORDER BY p.name LIMIT v_limit) x;
  ELSIF v_type = 'warehouse' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', w.id, 'name', w.name, 'code', w.code) r
        FROM public.warehouses w
       WHERE w.organization_id = p_org AND w.deleted_at IS NULL AND COALESCE(w.is_active, true)
         AND (w.name ILIKE v_like OR COALESCE(w.code, '') ILIKE v_like)
       ORDER BY w.name LIMIT v_limit) x;
  ELSIF v_type = 'invoice' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', i.id, 'name', i.invoice_number, 'number', i.invoice_number,
                                'status', i.status, 'total', i.total_amount, 'customer', c.name) r
        FROM public.invoices i
        LEFT JOIN public.customers c ON c.id = i.customer_id
       WHERE i.organization_id = p_org AND i.deleted_at IS NULL
         AND (i.invoice_number ILIKE v_like OR COALESCE(c.name, '') ILIKE v_like)
         AND (p_args->>'status' IS NULL OR i.status::text = p_args->>'status')
       ORDER BY i.created_at DESC LIMIT v_limit) x;
  ELSIF v_type = 'purchase_order' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', o.id, 'name', o.order_number, 'number', o.order_number,
                                'status', o.status, 'total', o.total_amount, 'vendor', v.name) r
        FROM public.purchase_orders o
        LEFT JOIN public.vendors v ON v.id = o.vendor_id
       WHERE o.organization_id = p_org AND o.deleted_at IS NULL
         AND (o.order_number ILIKE v_like OR COALESCE(v.name, '') ILIKE v_like)
         AND (p_args->>'status' IS NULL OR o.status::text = p_args->>'status')
       ORDER BY o.created_at DESC LIMIT v_limit) x;
  END IF;

  RETURN jsonb_build_object(
    'type', v_type,
    'shown', COALESCE(jsonb_array_length(v_rows), 0),
    'records', COALESCE(v_rows, '[]'::jsonb)
  );
END;
$$;

-- ---------- action_refs: warehouse, invoice, purchase_order ----------
CREATE OR REPLACE FUNCTION soft_ai.action_refs(p_org UUID, p_user UUID, p_refs JSONB)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = soft_ai, public, pg_temp
AS $$
DECLARE
  v_ref JSONB;
  v_type TEXT;
  v_id UUID;
  v_info JSONB;
  v_out JSONB := '{}'::jsonb;
BEGIN
  IF p_refs IS NULL OR jsonb_typeof(p_refs) <> 'array' THEN
    RETURN '{}'::jsonb;
  END IF;

  FOR v_ref IN SELECT * FROM jsonb_array_elements(p_refs)
  LOOP
    v_type := v_ref->>'type';
    BEGIN
      v_id := (v_ref->>'id')::uuid;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = format('invalid id for %s', COALESCE(v_type, 'record'));
    END;

    CASE v_type
      WHEN 'customer' THEN
        SELECT jsonb_build_object('name', name) INTO v_info
          FROM public.customers WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'vendor' THEN
        SELECT jsonb_build_object('name', name) INTO v_info
          FROM public.vendors WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'product' THEN
        SELECT jsonb_build_object('name', name, 'sku', sku, 'selling_price', selling_price, 'cost_price', cost_price) INTO v_info
          FROM public.products WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'employee' THEN
        SELECT jsonb_build_object('name', trim(concat_ws(' ', first_name, last_name)), 'user_id', user_id) INTO v_info
          FROM public.employees WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'leave_type' THEN
        SELECT jsonb_build_object('name', name) INTO v_info
          FROM public.leave_types WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'leave_request' THEN
        SELECT jsonb_build_object('name', trim(concat_ws(' ', e.first_name, e.last_name)), 'leave_type', t.name,
                                  'start_date', l.start_date, 'end_date', l.end_date, 'days', l.days, 'status', l.status) INTO v_info
          FROM public.leave_requests l
          JOIN public.employees e ON e.id = l.employee_id
          LEFT JOIN public.leave_types t ON t.id = l.leave_type_id
         WHERE l.id = v_id AND l.organization_id = p_org;
      WHEN 'lead' THEN
        SELECT jsonb_build_object('name', contact_name, 'company', company_name, 'status', status) INTO v_info
          FROM public.leads WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'expense_account' THEN
        SELECT jsonb_build_object('name', code || ' ' || name) INTO v_info
          FROM public.accounts WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL AND account_type = 'expense';
      WHEN 'cash_account' THEN
        SELECT jsonb_build_object('name', code || ' ' || name) INTO v_info
          FROM public.accounts WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL AND account_type = 'asset';
      WHEN 'bank_account' THEN
        SELECT jsonb_build_object('name', name || ' (…' || right(COALESCE(account_number, ''), 4) || ')') INTO v_info
          FROM public.bank_accounts WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'project' THEN
        SELECT jsonb_build_object('name', name) INTO v_info
          FROM public.projects WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'warehouse' THEN
        SELECT jsonb_build_object('name', name, 'code', code) INTO v_info
          FROM public.warehouses WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'invoice' THEN
        SELECT jsonb_build_object('name', invoice_number, 'number', invoice_number, 'status', status, 'total', total_amount) INTO v_info
          FROM public.invoices WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'purchase_order' THEN
        SELECT jsonb_build_object('name', order_number, 'number', order_number, 'status', status, 'total', total_amount) INTO v_info
          FROM public.purchase_orders WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'quotation' THEN
        SELECT jsonb_build_object('name', quotation_number, 'number', quotation_number, 'status', status, 'total', total_amount) INTO v_info
          FROM public.quotations WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'expense' THEN
        SELECT jsonb_build_object('name', expense_number, 'number', expense_number, 'status', status, 'total', total_amount) INTO v_info
          FROM public.expenses WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'task' THEN
        SELECT jsonb_build_object('name', title, 'status', status) INTO v_info
          FROM public.tasks WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      ELSE
        RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = format('unknown record type: %s', v_type);
    END CASE;

    IF v_info IS NULL THEN
      RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001',
        DETAIL = format('%s not found (use find_records to get a valid id)', replace(v_type, '_', ' '));
    END IF;
    v_out := v_out || jsonb_build_object(v_type || ':' || v_id, v_info);
  END LOOP;
  RETURN v_out;
END;
$$;

-- ---------- record_state: stock_adjustment, inbox_message, company_theme ----------
CREATE OR REPLACE FUNCTION soft_ai.record_state(p_org UUID, p_kind TEXT, p_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = soft_ai, public, pg_temp
AS $$
DECLARE
  v JSONB;
BEGIN
  CASE p_kind
    WHEN 'customer' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', customer_number, 'name', name) INTO v
        FROM public.customers WHERE id = p_id AND organization_id = p_org;
    WHEN 'lead' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', lead_number, 'name', contact_name, 'status', status) INTO v
        FROM public.leads WHERE id = p_id AND organization_id = p_org;
    WHEN 'invoice' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', invoice_number, 'status', status, 'total', total_amount::text) INTO v
        FROM public.invoices WHERE id = p_id AND organization_id = p_org;
    WHEN 'quotation' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', quotation_number, 'status', status, 'total', total_amount::text) INTO v
        FROM public.quotations WHERE id = p_id AND organization_id = p_org;
    WHEN 'purchase_order' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', order_number, 'status', status, 'total', total_amount::text) INTO v
        FROM public.purchase_orders WHERE id = p_id AND organization_id = p_org;
    WHEN 'expense' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', expense_number, 'status', status, 'total', total_amount::text) INTO v
        FROM public.expenses WHERE id = p_id AND organization_id = p_org;
    WHEN 'leave_request' THEN
      SELECT jsonb_build_object('deleted', false, 'status', status) INTO v
        FROM public.leave_requests WHERE id = p_id AND organization_id = p_org;
    WHEN 'task' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'name', title, 'status', status) INTO v
        FROM public.tasks WHERE id = p_id AND organization_id = p_org;
    WHEN 'product' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', sku, 'name', name) INTO v
        FROM public.products WHERE id = p_id AND organization_id = p_org;
    WHEN 'stock_adjustment' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', adjustment_number, 'status', status, 'name', reason) INTO v
        FROM public.stock_adjustments WHERE id = p_id AND organization_id = p_org;
    WHEN 'inbox_message' THEN
      SELECT jsonb_build_object('deleted', false, 'number', NULL, 'name', left(COALESCE(body, ''), 80)) INTO v
        FROM public.inbox_messages WHERE id = p_id AND organization_id = p_org;
    WHEN 'company_theme' THEN
      -- p_id is the organization id; theme preset is verified by the panel via executedStatus
      SELECT jsonb_build_object(
               'deleted', false,
               'number', NULL,
               'name', COALESCE(settings->>'erp_theme_preset', ''),
               'status', COALESCE(settings->>'erp_theme_preset', '')
             ) INTO v
        FROM public.company_settings WHERE organization_id = p_org;
      IF v IS NULL THEN
        -- still "exists" as org-level: allow empty theme as exists=false only when org missing
        IF EXISTS (SELECT 1 FROM public.organizations WHERE id = p_org) THEN
          v := jsonb_build_object('deleted', false, 'number', NULL, 'name', '', 'status', '');
        END IF;
      END IF;
    ELSE
      RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = format('unknown record kind: %s', p_kind);
  END CASE;
  RETURN COALESCE(jsonb_build_object('exists', true) || v, jsonb_build_object('exists', false));
END;
$$;

REVOKE EXECUTE ON FUNCTION soft_ai.tool_find_records(UUID, UUID, JSONB), soft_ai.action_refs(UUID, UUID, JSONB),
  soft_ai.record_state(UUID, TEXT, UUID), soft_ai.org_today(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION soft_ai.tool_find_records(UUID, UUID, JSONB), soft_ai.action_refs(UUID, UUID, JSONB),
  soft_ai.record_state(UUID, TEXT, UUID), soft_ai.org_today(UUID) TO soft_ai_service;
