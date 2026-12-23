export const clients = [
  { value: "codex", label: "Codex" },
  { value: "claude", label: "Claude Code" },
  { value: "cursor", label: "Cursor" },
] as const;

export interface McpProfile {
  client: (typeof clients)[number]["value"];
  instance: "first" | "second";
}

export const initialProfile: McpProfile = {
  client: "codex",
  instance: "first",
};

export function variable({ client, instance }: McpProfile) {
  return `JANOSIK_DESKTOP_${client.toUpperCase()}${instance === "second" ? "_2" : ""}_TOKEN`;
}

// Only the bound HTTP address and a variable reference enter the template.
// Keep the web server entry and its JANOSIK_TOKEN independent.
export function template(profile: McpProfile, url: string) {
  const name =
    profile.instance === "second" ? "janosik_desktop_2" : "janosik_desktop";
  const env = variable(profile);
  if (profile.client === "codex") {
    return {
      file: "~/.codex/config.toml",
      snippet: `[mcp_servers.${name}]\nurl = "${url}"\nbearer_token_env_var = "${env}"`,
    };
  }
  const claude = profile.client === "claude";
  const headers = {
    Authorization: "Bearer ${" + (claude ? "" : "env:") + env + "}",
  };
  const server = claude ? { type: "http", url, headers } : { url, headers };
  return {
    file: claude ? ".mcp.json" : "~/.cursor/mcp.json",
    snippet: JSON.stringify({ mcpServers: { [name]: server } }, null, 2),
  };
}
