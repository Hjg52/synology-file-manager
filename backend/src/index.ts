import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { app } = await buildApp({ config });

for (const issue of config.configIssues) app.log.warn({ issue }, "configuration incomplete");
if (!config.COOKIE_SECURE) app.log.warn("COOKIE_SECURE=false: only use this for local development over plain HTTP");
if (!config.DSM_TLS_REJECT_UNAUTHORIZED) app.log.warn("DSM_TLS_REJECT_UNAUTHORIZED=false: DSM certificate is not verified");

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: config.HOST, port: config.PORT });
