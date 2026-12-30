// Egress lanes for the Free OC gateway. Each lane is a distinct local source
// address (IPv4 or any assigned global IPv6 address) or an operator-supplied
// proxy. Lanes are network paths only: they never select a different model
// provider, credential or paid tier. Auto-detection only binds addresses that
// are actually assigned to an UP interface on this machine.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";

export type EgressKind = "direct-v4" | "direct-v6" | "direct" | "proxy";

export interface EgressLane {
  id: string;
  kind: EgressKind;
  label: string;
  family?: 4 | 6;
  localAddress?: string;
  /** Secret proxy URL; never include in API responses, logs or panel HTML. */
  proxyUrl?: string;
}

export interface PublicEgressLane {
  id: string;
  kind: EgressKind;
  label: string;
  family: number | null;
  boundLocalAddress: boolean;
  proxy: boolean;
}

const SKIP_IFACE_RE = /^(lo|docker|br-|veth|virbr|lxc|cni|flannel|podman|cali|vxlan)/i;
const MAX_LANES = 12;

function interfaceIsUp(name: string): boolean {
  try {
    const value = fs.readFileSync(`/sys/class/net/${name}/operstate`, "utf8").trim().toLowerCase();
    return value === "up" || value === "unknown";
  } catch {
    return true;
  }
}

function scopeGlobalIpv6(address: string): boolean {
  const addr = address.toLowerCase();
  return !addr.startsWith("fe80:") && !addr.startsWith("fc") && !addr.startsWith("fd") && addr !== "::1";
}

function usableIpv4(address: string): boolean {
  if (!address || address === "127.0.0.1" || address === "0.0.0.0") return false;
  return !address.startsWith("169.254.");
}

/**
 * Discover direct egress lanes from interfaces that are up and assigned a
 * usable address, plus optional operator proxy URLs (FREE_OC_PROXIES).
 */
export function detectEgressLanes(env: NodeJS.ProcessEnv = process.env): EgressLane[] {
  const lanes: EgressLane[] = [];
  const kindsFilter = (env.FREE_OC_EGRESS_LANES || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allow = (kind: string) => {
    if (kindsFilter.length === 0 || kindsFilter.includes("auto") || kindsFilter.includes("all")) return true;
    if (kind === "direct-v4") return kindsFilter.includes("ipv4") || kindsFilter.includes("v4");
    if (kind === "direct-v6") return kindsFilter.includes("ipv6");
    if (kind === "proxy") return kindsFilter.includes("proxy");
    return kindsFilter.includes("direct");
  };

  const v4: string[] = [];
  const v6: string[] = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const [name, entries] of Object.entries(ifaces)) {
      if (!entries || SKIP_IFACE_RE.test(name) || !interfaceIsUp(name)) continue;
      for (const entry of entries) {
        if (!entry || entry.internal) continue;
        const family = typeof entry.family === "string" ? entry.family : String(entry.family);
        if ((family === "IPv4" || family === "4") && usableIpv4(entry.address)) v4.push(entry.address);
        else if ((family === "IPv6" || family === "6") && scopeGlobalIpv6(entry.address)) v6.push(entry.address);
      }
    }
  } catch {
    // Fall through to proxy/default lanes.
  }

  if (allow("direct-v4")) {
    const seen = new Set<string>();
    for (const addr of v4) {
      if (seen.has(addr)) continue;
      seen.add(addr);
      const id = lanes.some((l) => l.kind === "direct-v4") ? `ipv4-${seen.size}` : "ipv4";
      lanes.push({ id, kind: "direct-v4", label: `${id} (source IPv4)`, family: 4, localAddress: addr });
      if (lanes.length >= MAX_LANES) break;
    }
  }
  if (allow("direct-v6")) {
    let index = 0;
    const seen = new Set<string>();
    for (const addr of v6) {
      if (seen.has(addr)) continue;
      seen.add(addr);
      index += 1;
      lanes.push({ id: `ipv6-${index}`, kind: "direct-v6", label: `ipv6-${index} (source IPv6)`, family: 6, localAddress: addr });
      if (lanes.length >= MAX_LANES) break;
    }
  }

  if (allow("proxy")) {
    const rawProxies = (env.FREE_OC_PROXIES || "")
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    let proxyIndex = 0;
    for (const raw of rawProxies) {
      if (lanes.length >= MAX_LANES) break;
      try {
        const parsed = new URL(raw);
        if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) continue;
        proxyIndex += 1;
        const id = `proxy-${proxyIndex}`;
        lanes.push({ id, kind: "proxy", label: `${id} (configured proxy)`, proxyUrl: raw });
      } catch {
        // Ignore malformed proxy entries without echoing secrets.
      }
    }
  }

  if (lanes.length === 0) {
    lanes.push({ id: "direct", kind: "direct", label: "direct (system default source)" });
  }
  return lanes;
}

export function publicEgressLanes(lanes: EgressLane[]): PublicEgressLane[] {
  return lanes.map((lane) => ({
    id: lane.id,
    kind: lane.kind,
    label: lane.label,
    family: lane.family ?? null,
    boundLocalAddress: Boolean(lane.localAddress),
    proxy: lane.kind === "proxy",
  }));
}

export interface EgressRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

function nodeRequest(lane: EgressLane, req: EgressRequest): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const target = new URL(req.url);
    const mod = target.protocol === "https:" ? https : http;
    const options: Record<string, any> = {
      hostname: target.hostname.replace(/^\[|\]$/g, ""),
      port: target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers: req.headers,
      agent: false,
    };
    if (lane.family === 4 || lane.family === 6) options.family = lane.family;
    if (lane.localAddress) options.localAddress = lane.localAddress;

    let nodeReq: http.ClientRequest;
    const onAbort = () => {
      try {
        nodeReq.destroy(req.signal?.reason instanceof Error ? req.signal.reason : new Error("Aborted"));
      } catch {}
    };
    const cleanup = () => req.signal?.removeEventListener("abort", onAbort);

    try {
      nodeReq = mod.request(options, (incoming) => {
        if (settled) {
          incoming.resume();
          return;
        }
        settled = true;
        cleanup();
        const status = incoming.statusCode || 502;
        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(key, item);
          else if (value !== undefined) headers.set(key, value);
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            incoming.on("data", (chunk: Buffer | string) => {
              try {
                controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));
              } catch {}
            });
            incoming.on("end", () => {
              try {
                controller.close();
              } catch {}
            });
            incoming.on("error", (err) => {
              try {
                controller.error(err);
              } catch {}
            });
            incoming.on("aborted", () => {
              try {
                controller.error(new Error("upstream response aborted"));
              } catch {}
            });
          },
          cancel() {
            try {
              incoming.destroy();
            } catch {}
          },
        });
        try {
          resolve(new Response(stream, { status, headers }));
        } catch (err) {
          incoming.destroy();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    } catch (err) {
      finishError(err);
      return;
    }
    nodeReq.on("error", finishError);
    if (req.signal) {
      if (req.signal.aborted) {
        onAbort();
        finishError(req.signal.reason || new DOMException("Aborted", "AbortError"));
        return;
      }
      req.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      if (req.body !== undefined) nodeReq.write(req.body);
      nodeReq.end();
    } catch (err) {
      finishError(err);
    }
  });
}

/**
 * Send one upstream request through a lane. Direct lanes use node:http(s) so
 * family/localAddress binding is honored (Bun's fetch ignores localAddress);
 * proxy lanes use Bun fetch's proxy transport.
 */
export async function egressRequest(lane: EgressLane, req: EgressRequest): Promise<Response> {
  if (lane.kind === "proxy" && lane.proxyUrl) {
    return fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: req.signal,
      proxy: lane.proxyUrl,
    });
  }
  return nodeRequest(lane, req);
}
