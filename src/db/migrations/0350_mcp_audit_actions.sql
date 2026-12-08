-- MCP (AI assistants): who connected an AI app, who disconnected it and
-- which tools it called, for the tenant's audit log.
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'mcp_connection_created';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'mcp_connection_revoked';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'mcp_tool_called';
