# Orange Genie MCP server

The server behind the Orange Genie connector. Add it to Claude, ChatGPT, Hermes or any agent that takes a remote MCP server:

    https://orange-genie-mcp-production.up.railway.app/mcp

It gives the agent Genie's skills list, search over the shared OrangeGenie Mesh, the per-user daily meter, and, for an agent attached to a .agent name on xearn.com, that name's Genie Messages.

## Run it yourself

    cd mcp
    npm install
    npm start            # http://127.0.0.1:8787/mcp  (health: /health)

Settings (all optional):

- `PORT` (default 8787)
- `GENIE_API` (default the public Orange Genie API)
- `PUBLIC_URL`, `OAUTH_ISSUER` for the OAuth discovery documents

The skills list is read from `../plugins/genie/capabilities.json`.

Tests, with the server running on port 8788: `URL=http://127.0.0.1:8788/mcp node test_onboarding.mjs`

MIT, like the rest of this repo.
