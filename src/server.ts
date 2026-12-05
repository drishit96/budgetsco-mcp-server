#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import "dotenv/config";

import { createMcpServer } from "./mcp.js";

if (!process.env.BUDGETSCO_ACCESS_TOKEN) {
  throw new Error(
    "BUDGETSCO_ACCESS_TOKEN environment variable is not set. Please set it to your Budgetsco personal access token.",
  );
}

const server = createMcpServer();
const transport = new StdioServerTransport();
await server.connect(transport);

process.on("SIGINT", () => {
  console.error("Shutting down server...");
  process.exit(0);
});
