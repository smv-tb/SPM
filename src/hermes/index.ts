import "dotenv/config";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHermesServer, STDIO_PRINCIPAL } from "./server";

const server = createHermesServer(STDIO_PRINCIPAL);
const transport = new StdioServerTransport();
await server.connect(transport);
