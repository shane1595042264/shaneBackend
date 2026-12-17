// The PAT scopes, one list for minting (auth/routes.ts) and for tokens the
// OAuth sign-in issues to MCP connectors (modules/oauth). A const tuple so
// z.enum can enforce it. Adding a scope = append here AND surface it in the
// frontend mint dialog (components/settings/mint-token-dialog.tsx).
export const ALLOWED_SCOPES = [
  "entries:write",
  "suggestions:write",
  "comments:write",
  "reactions:write",
  "knowledge:write",
  "trips:write",
  "practice:write",
  "humor:write",
] as const;

export type Scope = (typeof ALLOWED_SCOPES)[number];
