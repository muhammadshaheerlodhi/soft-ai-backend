# Soft AI backend — rules for agents

Hono + Gemini service for Softoras Soft AI. Own git repo. Live: Render. Local tests need local Supabase only.

## Phase 1 product rules (Dec 2026)
- Soft AI may propose writes: create drafts, send Conversations email, post stock adjustments, post invoices, confirm POs, delete safe records, change theme.
- User confirms with **Allow once** or **Allow always (this chat only)**. Grants live in `soft_ai.conversation_action_grants` keyed by `(conversation_id, user_id, action_name)` — never org-wide.
- Soft AI **never** processes or records payments (no charge card, no payment receipt, no bank transfer as Soft AI). Do not register payment actions.
- Soft AI never writes ERP tables itself; the ERP browser panel runs `ACTION_HANDLERS` after `/v1/actions/:id/start`.

## Adding a new action
1. `src/actions/registry.ts` — definition (risk, refs, preview, undo).
2. Migration if `find_records` / `action_refs` / `record_state` need new types (copy `115_...sql` patterns).
3. Matching handler in ERP `src/features/soft-ai/lib/action-handlers.ts` (same action name).
4. Tests: `test/unit` and/or `test/integration/actions.test.ts`.
5. Update `src/chat/prompt.ts` + `capabilities.ts` labels if the action is user-facing.
6. Never add payment actions.

## Migrations
- Soft AI schema: `db/migrations/100_*.sql` … `115_*.sql`. Safe to re-run.
- Owner runs SQL manually (local or live). Agents must not run SQL against live Supabase.

## Git
- Feature branch from current tip. Never commit to `main`, never push — owner pushes.

## Tests
- `npm run test:unit` — no DB required for most unit tests.
- `npm test` / `npm run test:integration` — local Supabase only (tests refuse other DBs).
- `npm run typecheck` before finishing.
