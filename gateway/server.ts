#!/usr/bin/env bun
// Entry point for the local Free OC gateway service.
import dns from "node:dns";

// Upstream is dual-stack behind Cloudflare. On some networks the IPv6 path is
// throttled while IPv4 is healthy (observed: IPv6 returns 429 for every
// request, IPv4 returns 200 for the very same call). Prefer IPv4, with IPv6
// retained as fallback when IPv4 is unreachable.
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_UPSTREAM_BASE,
  GATEWAY_PROVIDER,
  GATEWAY_VERSION,
  startGateway,
} from "./app.ts";
import { DEFAULT_CATALOG_URL } from "./models.ts";

const host = process.env.FREE_OC_HOST || DEFAULT_HOST;
const portRaw = process.env.FREE_OC_PORT || String(DEFAULT_PORT);
const port = Number(portRaw);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`[free-oc] invalid FREE_OC_PORT: ${portRaw}`);
  process.exit(1);
}
const upstreamBase = process.env.FREE_OC_UPSTREAM_BASE || DEFAULT_UPSTREAM_BASE;
const catalogUrl = process.env.FREE_OC_CATALOG_URL || DEFAULT_CATALOG_URL;
const discover = process.env.FREE_OC_DISABLE_DISCOVERY !== "1";

let gateway: Awaited<ReturnType<typeof startGateway>> | null = null;

async function main(): Promise<void> {
  gateway = await startGateway({
    host,
    port,
    upstreamBase,
    catalogUrl,
    discover,
    logger: {
      info: (...args: any[]) => console.log(...args),
      warn: (...args: any[]) => console.warn(...args),
    },
  });
  const runtime = `bun/${(globalThis as any).Bun?.version || process.versions.bun || "unknown"}`;
  console.log(`[free-oc] ${GATEWAY_PROVIDER} v${GATEWAY_VERSION} listening on ${gateway.url} (${runtime})`);
  console.log(`[free-oc] upstream: ${upstreamBase}`);
}

async function shutdown(signal: string): Promise<void> {
  console.log(`[free-oc] shutting down (${signal})...`);
  try {
    await gateway?.close();
  } catch {}
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

main().catch((err) => {
  console.error(`[free-oc] failed to start: ${err?.stack || err}`);
  process.exit(1);
});
