import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerCategoriesTools } from "./modules/categories/categories.tools.js";
import { registerCurrencyTools } from "./modules/currency/currency.tools.js";
import { registerRecurringTransactionTool } from "./modules/recurringTransactions/recurringTransaction.tools.js";
import { registerTargetTools } from "./modules/target/target.tools.js";
import { registerTransactionsTools } from "./modules/transactions/transaction.tools.js";
import { BUDGETSCO_APP_BASE_URL } from "./utils/urls.js";

export interface McpServerOptions {
  iconBaseUrl?: string;
}

/**
 * Creates and configures a Budgetsco MCP server instance with all tool modules registered.
 */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const iconBaseUrl = (options.iconBaseUrl ?? BUDGETSCO_APP_BASE_URL).replace(
    /\/+$/,
    "",
  );

  const server = new McpServer({
    description:
      "Manage transactions, budgets, categories, recurring transactions, and currency preferences in Budgetsco.",
    icons: [
      {
        mimeType: "image/png",
        sizes: ["192x192"],
        src: `${iconBaseUrl}/icons/budgetsco_192x192_v1.png`,
      },
      {
        mimeType: "image/png",
        sizes: ["512x512"],
        src: `${iconBaseUrl}/icons/budgetsco_512x512_v1.png`,
      },
    ],
    name: "Budgetsco MCP Server",
    title: "Budgetsco",
    version: "1.0.0",
    websiteUrl: BUDGETSCO_APP_BASE_URL,
  });

  registerTransactionsTools(server);
  registerCategoriesTools(server);
  registerRecurringTransactionTool(server);
  registerTargetTools(server);
  registerCurrencyTools(server);

  return server;
}
