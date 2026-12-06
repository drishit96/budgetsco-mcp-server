# Budgetsco MCP Server

MCP Server for Budgetsco, enabling personal finance management through transactions, budgeting, and financial tracking capabilities.

## Table of Contents

- [Prerequisites](#prerequisites)
- [Setup](#setup)
- [Available Tools](#available-tools)
- [Development](#development)
- [Configuration](#configuration)
- [License](#license)

## Prerequisites

- Node.js (version 22.x recommended)
  - Check your Node.js version with: `node --version`
- pnpm (version 11.x recommended, or enable via `corepack enable`)
  - Check your pnpm version with: `pnpm --version`
- A Budgetsco personal access token

## Setup

1. Clone the repository
2. Create a `.env` file in the root directory with your Budgetsco access token:
   ```env
   BUDGETSCO_ACCESS_TOKEN='your_access_token_here'
   ```
3. Install dependencies:
   ```bash
   pnpm install
   ```

## Available Tools

The server provides several tools for managing personal finances:

### Transactions

- Create, edit, and delete transactions
- View transaction history with flexible filters
- Support for various payment modes (Cash, Credit Card, UPI, etc.)

### Categories

- Get predefined and custom categories
- Create and manage custom categories
- Categorize transactions for better financial tracking

### Recurring Transactions

- Set up automated recurring transactions
- Manage daily, monthly, or yearly recurring entries
- Skip or mark recurring transactions as complete

### Budgeting

- Set and manage budgets for different categories
- Track budget utilization
- Get detailed budget breakdowns

### Currency

- Set and manage currency preferences
- Support for multiple international currencies

## Development

Available commands:

- `pnpm run dev`: Launch [MCP Inspector](https://github.com/modelcontextprotocol/inspector) against the stdio server (`tsx src/server.ts`)
- `pnpm run dev:http`: Run the Streamable HTTP server in development (`tsx src/http.ts`)
- `pnpm run start`: Run the stdio server
- `pnpm run start:http`: Run the built Streamable HTTP server (`node dist/http.js`)
- `pnpm run build`: Build the project
- `pnpm run lint`: Run linting checks
- `pnpm run format`: Format code
- `pnpm run test`: Run tests

## Configuration

### Environment Variables

- `BUDGETSCO_ACCESS_TOKEN` (required for stdio mode): Your Budgetsco personal access token
- `BUDGETSCO_API_URL` (optional): Override the Budgetsco API base URL (defaults to `https://budgetsco.fly.dev/api`)
- `OAUTH_JWE_SECRET` (required in production HTTP mode): Secret used to encrypt OAuth clients, codes, and tokens as JWEs
- `PUBLIC_URL` (optional, HTTP mode): Public base URL for OAuth metadata/issuer (defaults to `http://127.0.0.1:<PORT>`)
- `PORT` (optional, HTTP mode): Port for the HTTP server (defaults to `8080`)
- `HOST` (optional, HTTP mode): Host for the HTTP server (defaults to `0.0.0.0`)

### Client Configuration

#### Local (stdio)

To use the local stdio MCP server with clients like Claude, add the following configuration:

```json
{
  "mcpServers": {
    "budgetsco": {
      "command": "npx",
      "args": ["@budgetsco/mcp"],
      "env": {
        "BUDGETSCO_ACCESS_TOKEN": "<YOUR_TOKEN>"
      }
    }
  }
}
```

#### Hosted (Streamable HTTP)

Connect your MCP client to `https://budgetsco-mcp.fly.dev/mcp` and complete the OAuth prompt in your browser (paste your Budgetsco Personal Access Token once when prompted).

For clients that do not use OAuth, you can still pass your token directly in the `Authorization` header:

```json
{
  "mcpServers": {
    "budgetsco": {
      "type": "http",
      "url": "https://budgetsco-mcp.fly.dev/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

## Hosting on Fly.io

This repository includes a `Dockerfile` and `fly.toml` configured for a stateless Streamable HTTP server in the `fra` region with scale-to-zero (`min_machines_running = 0`).

```bash
fly launch --copy-config --no-deploy
fly secrets set OAUTH_JWE_SECRET="$(openssl rand -hex 32)"
fly deploy --ha=false
```

### Automated Deployment (GitHub Actions)

[`.github/workflows/deploy-to-prod.yml`](.github/workflows/deploy-to-prod.yml) deploys to Fly.io automatically on pushes to `main` or manual `workflow_dispatch`. Add `FLY_API_TOKEN` to the `production` GitHub environment secrets (created via `fly tokens create deploy -x 999999h`).

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

---

Built with the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/sdk`). The server uses stdio transport; log diagnostics to stderr only so stdout stays reserved for JSON-RPC.
