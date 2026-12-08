// The admin moderation actions accepted by POST /api/admin/questions/[id]
// (app/api/admin/questions/[id]/route.ts). Kept out of the route file: a
// Next.js route may only export its HTTP handlers and route segment config.
export const ADMIN_QUESTION_ACTIONS = ["clear-answer"] as const;
