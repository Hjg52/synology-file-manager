import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pino from "pino";
import { buildApp, type AppDeps, type Services } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/client.js";
import { FakeDsm } from "./fakeDsm.js";

export const SECRET = "test-secret-test-secret-test-secret-0123456789";

export interface Harness {
  app: FastifyInstance;
  services: Services;
  dsm: FakeDsm;
  db: Db;
  clock: { now: number };
  close: () => Promise<void>;
}

export async function makeHarness(env: Record<string, string> = {}, extra: Partial<AppDeps> = {}): Promise<Harness> {
  const dsm = new FakeDsm();
  await dsm.start();
  const db = openDb(":memory:");
  const clock = { now: Date.now() };
  const config = loadConfig({
    NODE_ENV: "test",
    DSM_URL: dsm.url,
    SESSION_SECRET: SECRET,
    COOKIE_SECURE: "true",
    LOG_LEVEL: "fatal",
    ...env,
  });
  const { app, services } = await buildApp({ config, db, logger: pino({ level: "silent" }), now: () => clock.now, ...extra });
  await app.ready();
  return {
    app,
    services,
    dsm,
    db,
    clock,
    close: async () => {
      await app.close();
      await dsm.stop();
      db.$client.close();
    },
  };
}

export function cookieFrom(res: LightMyRequestResponse, name = "__Host-sfm_session"): string | undefined {
  const c = res.cookies.find((x) => x.name === name);
  return c?.value || undefined;
}

export async function login(h: Harness, username: string, password: string, otp?: string) {
  const res = await h.app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { "x-csrf-token": "login" },
    payload: { username, password, ...(otp ? { otp } : {}) },
  });
  return { res, cookie: cookieFrom(res), body: res.json() as { csrfToken?: string; error?: { code: string } } };
}

export function authed(cookie: string, csrf?: string) {
  return { cookies: { "__Host-sfm_session": cookie }, headers: csrf ? { "x-csrf-token": csrf } : {} };
}
