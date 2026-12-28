// Shared types/constants for the "add an MCP connector" form — split out of
// McpConnectorFields.tsx (a component-only file, for Fast Refresh) so both
// that component and its callers (SessionToolsPanel.tsx,
// settings/forms/AddMcpServerModal.tsx) import the same shapes.

export interface McpConnectorFormState {
  name: string;
  transport: string;
  command: string;
  args: string;
  url: string;
}

export const EMPTY_MCP_CONNECTOR_FORM: McpConnectorFormState = {
  name: "", transport: "stdio", command: "", args: "", url: "",
};

export type OauthClientMode = "auto" | "custom";
export type McpAuthMode = "none" | "oauth";

// Whether the Connect/Add button should stay disabled because "bring your
// own OAuth client" was picked but no client ID was actually entered yet.
export function oauthClientIdMissing(
  authMode: McpAuthMode, oauthClientMode: OauthClientMode, oauthClientId: string
): boolean {
  return authMode === "oauth" && oauthClientMode === "custom" && !oauthClientId.trim();
}
