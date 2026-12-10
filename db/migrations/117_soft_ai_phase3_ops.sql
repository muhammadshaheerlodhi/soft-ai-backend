-- =====================================================================
-- Soft AI - 117: Phase 3 (conversation notes, tasks/projects, attendance,
-- invoice PDF email refs). Extends find_records / action_refs / record_state
-- with task + inbox_conversation; project/attendance record_state.
-- Payments / bank transfers stay out of Soft AI. Safe to re-run.
-- =====================================================================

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
    WHEN 'account'         THEN ARRAY['accounting.view', 'accounting.create', 'accounting.edit']
    WHEN 'expense'         THEN ARRAY['accounting.view', 'accounting.edit', 'accounting.approve']
    WHEN 'vendor_bill'     THEN ARRAY['purchases.view', 'purchases.edit', 'purchases.create']
    WHEN 'goods_receipt'   THEN ARRAY['purchases.view', 'purchases.create', 'purchases.approve']
    WHEN 'production_order' THEN ARRAY['inventory.view', 'inventory.create', 'inventory.edit']
    WHEN 'calendar_event'  THEN ARRAY['crm.view', 'projects.view', 'crm.create', 'projects.create']
    WHEN 'task'            THEN ARRAY['projects.view', 'projects.edit', 'projects.create']
    WHEN 'inbox_conversation' THEN ARRAY['crm.view', 'crm.create', 'crm.edit', 'sales.create']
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
  ELSIF v_type = 'account' THEN
    SELECT COALESCE(jsonb_agg(r ORDER BY r->>'name'), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', a.id, 'name', a.code || ' ' || a.name, 'code', a.code, 'type', a.account_type) r
        FROM public.accounts a
       WHERE a.organization_id = p_org AND a.deleted_at IS NULL AND a.is_active
         AND (a.name ILIKE v_like OR a.code ILIKE v_like)
       ORDER BY a.code LIMIT v_limit) x;
  ELSIF v_type = 'expense' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', e.id, 'name', e.expense_number, 'number', e.expense_number,
                                'status', e.status, 'total', e.total_amount, 'description', left(e.description, 120)) r
        FROM public.expenses e
       WHERE e.organization_id = p_org AND e.deleted_at IS NULL
         AND (e.expense_number ILIKE v_like OR e.description ILIKE v_like)
         AND (p_args->>'status' IS NULL OR e.status::text = p_args->>'status')
       ORDER BY e.created_at DESC LIMIT v_limit) x;
  ELSIF v_type = 'vendor_bill' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', b.id, 'name', b.bill_number, 'number', b.bill_number,
                                'status', b.status, 'total', b.total_amount, 'vendor', v.name) r
        FROM public.vendor_bills b
        LEFT JOIN public.vendors v ON v.id = b.vendor_id
       WHERE b.organization_id = p_org AND b.deleted_at IS NULL
         AND (b.bill_number ILIKE v_like OR COALESCE(v.name, '') ILIKE v_like)
         AND (p_args->>'status' IS NULL OR b.status::text = p_args->>'status')
       ORDER BY b.created_at DESC LIMIT v_limit) x;
  ELSIF v_type = 'goods_receipt' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', g.id, 'name', g.receipt_number, 'number', g.receipt_number,
                                'status', g.status, 'po', o.order_number) r
        FROM public.goods_receipts g
        LEFT JOIN public.purchase_orders o ON o.id = g.purchase_order_id
       WHERE g.organization_id = p_org AND g.deleted_at IS NULL
         AND (g.receipt_number ILIKE v_like OR COALESCE(o.order_number, '') ILIKE v_like)
         AND (p_args->>'status' IS NULL OR g.status::text = p_args->>'status')
       ORDER BY g.created_at DESC LIMIT v_limit) x;
  ELSIF v_type = 'production_order' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', p.id, 'name', p.order_number, 'number', p.order_number,
                                'status', p.status, 'product', pr.name) r
        FROM public.production_orders p
        LEFT JOIN public.products pr ON pr.id = p.product_id
       WHERE p.organization_id = p_org
         AND (p.order_number ILIKE v_like OR COALESCE(pr.name, '') ILIKE v_like)
         AND (p_args->>'status' IS NULL OR p.status::text = p_args->>'status')
       ORDER BY p.created_at DESC LIMIT v_limit) x;
  ELSIF v_type = 'calendar_event' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', e.id, 'name', e.title, 'status', NULL,
                                'start_time', e.start_time, 'end_time', e.end_time) r
        FROM public.calendar_events e
       WHERE e.organization_id = p_org AND e.deleted_at IS NULL
         AND e.title ILIKE v_like
       ORDER BY e.start_time DESC LIMIT v_limit) x;
  ELSIF v_type = 'task' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', t.id, 'name', t.title, 'status', t.status,
                                'priority', t.priority, 'due_date', t.due_date) r
        FROM public.tasks t
       WHERE t.organization_id = p_org AND t.deleted_at IS NULL
         AND t.title ILIKE v_like
         AND (p_args->>'status' IS NULL OR t.status::text = p_args->>'status')
       ORDER BY t.updated_at DESC NULLS LAST, t.created_at DESC LIMIT v_limit) x;
  ELSIF v_type = 'inbox_conversation' THEN
    SELECT COALESCE(jsonb_agg(r), '[]') INTO v_rows FROM (
      SELECT jsonb_build_object('id', c.id, 'name', COALESCE(c.contact_name, c.to_address, c.subject),
                                'status', c.status, 'channel', c.channel, 'subject', c.subject,
                                'to', c.to_address, 'email', c.contact_email) r
        FROM public.inbox_conversations c
       WHERE c.organization_id = p_org
         AND (
           COALESCE(c.contact_name, '') ILIKE v_like
           OR COALESCE(c.subject, '') ILIKE v_like
           OR COALESCE(c.to_address, '') ILIKE v_like
           OR COALESCE(c.contact_email, '') ILIKE v_like
         )
       ORDER BY c.updated_at DESC NULLS LAST LIMIT v_limit) x;
  END IF;

  RETURN jsonb_build_object(
    'type', v_type,
    'shown', COALESCE(jsonb_array_length(v_rows), 0),
    'records', COALESCE(v_rows, '[]'::jsonb)
  );
END;
$$;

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
        SELECT jsonb_build_object('name', name, 'number', project_number, 'status', status) INTO v_info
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
        SELECT jsonb_build_object('name', expense_number, 'number', expense_number, 'status', status, 'total', total_amount,
                                  'description', description, 'amount', amount, 'tax_amount', tax_amount,
                                  'expense_date', expense_date, 'payment_method', payment_method,
                                  'account_id', account_id, 'cash_account_id', cash_account_id, 'bank_account_id', bank_account_id,
                                  'vendor_id', vendor_id, 'category', category, 'reference_number', reference_number, 'notes', notes) INTO v_info
          FROM public.expenses WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'task' THEN
        SELECT jsonb_build_object('name', title, 'status', status, 'priority', priority, 'due_date', due_date) INTO v_info
          FROM public.tasks WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'inbox_conversation' THEN
        SELECT jsonb_build_object('name', COALESCE(contact_name, to_address, subject), 'status', status,
                                  'channel', channel, 'subject', subject, 'to', to_address) INTO v_info
          FROM public.inbox_conversations WHERE id = v_id AND organization_id = p_org;
      WHEN 'account' THEN
        SELECT jsonb_build_object('name', code || ' ' || name, 'code', code, 'type', account_type) INTO v_info
          FROM public.accounts WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL AND is_active;
      WHEN 'vendor_bill' THEN
        SELECT jsonb_build_object('name', bill_number, 'number', bill_number, 'status', status, 'total', total_amount) INTO v_info
          FROM public.vendor_bills WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'goods_receipt' THEN
        SELECT jsonb_build_object('name', receipt_number, 'number', receipt_number, 'status', status) INTO v_info
          FROM public.goods_receipts WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
      WHEN 'production_order' THEN
        SELECT jsonb_build_object('name', order_number, 'number', order_number, 'status', status) INTO v_info
          FROM public.production_orders WHERE id = v_id AND organization_id = p_org;
      WHEN 'calendar_event' THEN
        SELECT jsonb_build_object('name', title, 'start_time', start_time, 'end_time', end_time) INTO v_info
          FROM public.calendar_events WHERE id = v_id AND organization_id = p_org AND deleted_at IS NULL;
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
      SELECT jsonb_build_object(
               'deleted', false,
               'number', NULL,
               'name', COALESCE(settings->>'erp_theme_preset', ''),
               'status', COALESCE(settings->>'erp_theme_preset', '')
             ) INTO v
        FROM public.company_settings WHERE organization_id = p_org;
      IF v IS NULL AND EXISTS (SELECT 1 FROM public.organizations WHERE id = p_org) THEN
        v := jsonb_build_object('deleted', false, 'number', NULL, 'name', '', 'status', '');
      END IF;
    WHEN 'journal_entry' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', entry_number, 'status', status, 'name', description) INTO v
        FROM public.journal_entries WHERE id = p_id AND organization_id = p_org;
    WHEN 'vendor_bill' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', bill_number, 'status', status, 'total', total_amount::text) INTO v
        FROM public.vendor_bills WHERE id = p_id AND organization_id = p_org;
    WHEN 'goods_receipt' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', receipt_number, 'status', status) INTO v
        FROM public.goods_receipts WHERE id = p_id AND organization_id = p_org;
    WHEN 'production_order' THEN
      SELECT jsonb_build_object('deleted', false, 'number', order_number, 'status', status) INTO v
        FROM public.production_orders WHERE id = p_id AND organization_id = p_org;
    WHEN 'calendar_event' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'name', title, 'status', NULL) INTO v
        FROM public.calendar_events WHERE id = p_id AND organization_id = p_org;
    WHEN 'project' THEN
      SELECT jsonb_build_object('deleted', deleted_at IS NOT NULL, 'number', project_number, 'name', name, 'status', status) INTO v
        FROM public.projects WHERE id = p_id AND organization_id = p_org;
    WHEN 'attendance' THEN
      SELECT jsonb_build_object('deleted', false, 'status', status, 'name', attendance_date::text) INTO v
        FROM public.attendance WHERE id = p_id AND organization_id = p_org;
    ELSE
      RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = format('unknown record kind: %s', p_kind);
  END CASE;
  RETURN COALESCE(jsonb_build_object('exists', true) || v, jsonb_build_object('exists', false));
END;
$$;

REVOKE EXECUTE ON FUNCTION soft_ai.tool_find_records(UUID, UUID, JSONB), soft_ai.action_refs(UUID, UUID, JSONB),
  soft_ai.record_state(UUID, TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION soft_ai.tool_find_records(UUID, UUID, JSONB), soft_ai.action_refs(UUID, UUID, JSONB),
  soft_ai.record_state(UUID, TEXT, UUID) TO soft_ai_service;
