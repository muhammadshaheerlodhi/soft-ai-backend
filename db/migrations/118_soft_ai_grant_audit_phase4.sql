-- =====================================================================
-- Soft AI - 118: Phase 4 grant audit + scrub any payment-named grants.
-- Safe to re-run. Payments stay out of Soft AI forever.
-- =====================================================================

-- Activity entries for Allow always save / revoke (no soft_ai.actions row required).
CREATE OR REPLACE FUNCTION soft_ai.log_grant_activity(
  p_org UUID,
  p_actor UUID,
  p_event_type TEXT,
  p_description TEXT,
  p_conversation_id UUID,
  p_action_name TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = soft_ai, public, pg_temp
AS $$
BEGIN
  IF p_event_type NOT IN ('ai.grant.saved', 'ai.grant.revoked', 'ai.grant.revoked_all') THEN
    RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = 'bad grant event type';
  END IF;
  -- Only the owner's Soft AI chat in this organization.
  IF NOT EXISTS (
    SELECT 1 FROM soft_ai.conversations
     WHERE id = p_conversation_id
       AND organization_id = p_org
       AND user_id = p_actor
       AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = 'conversation not found';
  END IF;
  INSERT INTO public.activity_events (
    organization_id, event_type, category, entity_type, entity_id, actor_id, description, meta
  )
  VALUES (
    p_org,
    p_event_type,
    'ai',
    'soft_ai_conversation',
    p_conversation_id,
    p_actor,
    left(p_description, 500),
    jsonb_build_object(
      'source', 'soft_ai',
      'conversation_id', p_conversation_id,
      'action_name', p_action_name
    )
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION soft_ai.log_grant_activity(UUID, UUID, TEXT, TEXT, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION soft_ai.log_grant_activity(UUID, UUID, TEXT, TEXT, UUID, TEXT) TO soft_ai_service;

-- Never keep Allow always for payment-like names (defense in depth).
DELETE FROM soft_ai.conversation_action_grants
 WHERE action_name IN (
   'record_payment', 'take_payment', 'charge_card', 'process_payment',
   'record_customer_payment', 'post_payment'
 );
