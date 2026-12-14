import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`[startup] ${(err as Error).message}`);
  process.exit(1);
}

let app;
try {
  ({ app } = await buildApp({ config }));
} catch (err) {
  const e = err as NodeJS.ErrnoException;
  if (e.code === "EACCES" || e.code === "EROFS" || /unable to open database|readonly/i.test(e.message)) {
    console.error(`[startup] Cannot write the database in DATA_DIR (${config.DATA_DIR}). The folder must be writable by uid 1000. ` + `Use the named volume from docker-compose.yml, or chown 1000:1000 the bind-mounted folder. (${e.message})`);
  } else {
    console.error(`[startup] Failed to start: ${e.message}`);
  }
  process.exit(1);
}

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
