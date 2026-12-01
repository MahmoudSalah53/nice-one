import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import zlib from "node:zlib";
import { Client, type ClientChannel } from "ssh2";

const DEFAULT_SSH_HOST = "8.213.50.155";
const DEFAULT_SSH_PORT = 22;
const DEFAULT_SSH_USER = "ai";
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_REDIRECTS = 5;

const ALLOWED_NICEONE_COOKIE_NAMES = new Set([
  "_session",
  "_verify_token",
  "_offer_tab",
  "_hide_smart_banner",
  "PHPSESSID",
  "language",
  "currency",
  "i18n_redirected",
  "locale",
  "_locale",
  "_lang",
  "_currency",
  "_country",
  "country",
  "zone_id",
  "store_id",
  "city_id",
  "auth_token",
  "refresh_token",
  "customer_token",
  "user_token",
  "_token",
  "token",
]);

/**
 * Only forward genuine Nice One cookies upstream.
 * Forwarding unrelated localhost/analytics cookies (e.g. PostHog JSON cookies
 * containing localhost URLs) triggers AWS WAF (awselb/2.0) HTTP 403 Forbidden.
 */
export function sanitizeNiceOneCookie(
  cookieHeader?: string | null,
): string | undefined {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eqIdx = part.indexOf("=");
      const name = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).trim();
      if (!name) return false;
      return (
        ALLOWED_NICEONE_COOKIE_NAMES.has(name) ||
        name.startsWith("niceone_") ||
        name.startsWith("oc_")
      );
    });
  return kept.length > 0 ? kept.join("; ") : undefined;
}

interface SshTunnelConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
}

interface SaudiSshPoolState {
  client: Client | null;
  ready: boolean;
  connecting: Promise<Client> | null;
  configKey: string;
}

declare global {
  var __saudiSshPool: SaudiSshPoolState | undefined;
}

function getPool(): SaudiSshPoolState {
  if (!globalThis.__saudiSshPool) {
    globalThis.__saudiSshPool = {
      client: null,
      ready: false,
      connecting: null,
      configKey: "",
    };
  }
  return globalThis.__saudiSshPool;
}

export function getSaudiSshConfig(): SshTunnelConfig | null {
  const enabledFlag = (process.env.SAUDI_SSH_ENABLED || "").trim().toLowerCase();
  if (enabledFlag === "false" || enabledFlag === "0" || enabledFlag === "off") {
    return null;
  }

  const password = process.env.SAUDI_SSH_PASSWORD?.trim() || undefined;
  const rawKey = process.env.SAUDI_SSH_PRIVATE_KEY?.trim() || undefined;
  let privateKey: string | undefined;
  if (rawKey) {
    privateKey = rawKey.includes("BEGIN ")
      ? rawKey.replace(/\\n/g, "\n")
      : Buffer.from(rawKey, "base64").toString("utf8");
  }

  // Only activate SSH tunnel when credentials are provided in env
  if (!password && !privateKey) {
    return null;
  }

  const host = process.env.SAUDI_SSH_HOST?.trim() || DEFAULT_SSH_HOST;
  const parsedPort = Number(process.env.SAUDI_SSH_PORT || DEFAULT_SSH_PORT);
  const port =
    Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : DEFAULT_SSH_PORT;
  const username = process.env.SAUDI_SSH_USER?.trim() || DEFAULT_SSH_USER;

  return { host, port, username, password, privateKey };
}

function resetPoolClient(pool: SaudiSshPoolState, expectedClient?: Client) {
  if (expectedClient && pool.client && pool.client !== expectedClient) {
    return;
  }
  const prev = pool.client;
  pool.client = null;
  pool.ready = false;
  if (prev) {
    try {
      prev.end();
    } catch {
      // ignore
    }
  }
}

async function getConnectedSshClient(config: SshTunnelConfig): Promise<Client> {
  const pool = getPool();
  const nextKey = `${config.username}@${config.host}:${config.port}:${config.password ? "pw" : "key"}:${(config.password || config.privateKey || "").length}`;

  if (pool.configKey && pool.configKey !== nextKey) {
    resetPoolClient(pool);
    pool.connecting = null;
  }

  if (pool.client && pool.ready) {
    return pool.client;
  }

  if (pool.connecting) {
    return pool.connecting;
  }

  pool.configKey = nextKey;
  pool.connecting = new Promise<Client>((resolve, reject) => {
    const client = new Client();
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      pool.connecting = null;
      resetPoolClient(pool, client);
      reject(err);
    };

    client.on("ready", () => {
      if (settled) return;
      settled = true;
      pool.client = client;
      pool.ready = true;
      pool.connecting = null;
      console.log(
        `[Saudi SSH Tunnel] Connected to ${config.username}@${config.host}:${config.port}`,
      );
      resolve(client);
    });

    client.on("error", (err) => {
      console.error("[Saudi SSH Tunnel] Connection error:", err.message);
      if (!settled) {
        fail(err);
      } else {
        resetPoolClient(pool, client);
      }
    });

    client.on("close", () => {
      if (!settled) {
        fail(new Error("SSH tunnel closed before ready"));
      } else {
        resetPoolClient(pool, client);
      }
    });

    client.on("end", () => {
      resetPoolClient(pool, client);
    });

    client.connect({
      host: config.host,
      port: config.port,
      username: config.username,
      ...(config.password ? { password: config.password } : {}),
      ...(config.privateKey ? { privateKey: config.privateKey } : {}),
      readyTimeout: 15_000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      tryKeyboard: Boolean(config.password),
    });

    if (config.password) {
      client.on(
        "keyboard-interactive",
        (_name, _instructions, _lang, prompts, finish) => {
          finish(prompts.map(() => config.password || ""));
        },
      );
    }
  });

  return pool.connecting;
}

function openForwardChannel(
  client: Client,
  targetHost: string,
  targetPort: number,
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    const srcPort = 40000 + Math.floor(Math.random() * 20000);
    client.forwardOut("127.0.0.1", srcPort, targetHost, targetPort, (err, stream) => {
      if (err) return reject(err);
      resolve(stream);
    });
  });
}

function normalizeHeaders(
  raw?: HeadersInit,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;

  if (raw instanceof Headers) {
    raw.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }

  if (Array.isArray(raw)) {
    for (const [k, v] of raw) {
      out[k] = v;
    }
    return out;
  }

  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) {
      out[k] = String(v);
    }
  }
  return out;
}

async function normalizeBody(body?: BodyInit | null): Promise<Buffer | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), "utf8");
  }
  // Fallback for Blob / ReadableStream / FormData
  const ab = await new Response(body).arrayBuffer();
  return Buffer.from(ab);
}

function decompressBody(buf: Buffer, contentEncoding?: string): Buffer {
  if (!buf.length || !contentEncoding) return buf;
  const enc = contentEncoding.trim().toLowerCase();
  try {
    if (enc === "gzip" || enc === "x-gzip") {
      return zlib.gunzipSync(buf);
    }
    if (enc === "deflate") {
      return zlib.inflateSync(buf);
    }
    if (enc === "br") {
      return zlib.brotliDecompressSync(buf);
    }
  } catch {
    // If upstream lied about encoding, return raw bytes
  }
  return buf;
}

async function requestOnceViaSsh(
  config: SshTunnelConfig,
  url: URL,
  method: string,
  headers: Record<string, string>,
  bodyBuf: Buffer | null,
  timeoutMs: number,
  signal?: AbortSignal | null,
  attempt = 0,
): Promise<Response> {
  const isHttps = url.protocol === "https:";
  const targetPort = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const targetHost = url.hostname;

  let client: Client;
  let sshChannel: ClientChannel;
  try {
    client = await getConnectedSshClient(config);
    sshChannel = await openForwardChannel(client, targetHost, targetPort);
  } catch (err) {
    if (attempt === 0) {
      resetPoolClient(getPool());
      return requestOnceViaSsh(
        config,
        url,
        method,
        headers,
        bodyBuf,
        timeoutMs,
        signal,
        1,
      );
    }
    throw err;
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let socketToCleanup: tls.TLSSocket | ClientChannel = sshChannel;

    const cleanup = () => {
      try {
        socketToCleanup.destroy();
      } catch {
        // ignore
      }
      try {
        sshChannel.destroy();
      } catch {
        // ignore
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    sshChannel.on("error", (err: Error) => fail(err));

    const reqHeaders: Record<string, string> = { ...headers };
    const hasHeader = (name: string) =>
      Object.keys(reqHeaders).some((k) => k.toLowerCase() === name);

    if (!hasHeader("host")) {
      reqHeaders["Host"] = url.host;
    }
    if (!hasHeader("accept-encoding")) {
      reqHeaders["Accept-Encoding"] = "gzip, deflate, br";
    }
    if (!hasHeader("connection")) {
      reqHeaders["Connection"] = "close";
    }
    if (bodyBuf && bodyBuf.length > 0 && !hasHeader("content-length")) {
      reqHeaders["Content-Length"] = String(bodyBuf.length);
    }

    const requestFn = isHttps ? https.request : http.request;
    const req = requestFn(
      {
        hostname: targetHost,
        port: targetPort,
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        agent: false,
        createConnection: () => {
          if (isHttps) {
            const tlsSocket = tls.connect({
              socket: sshChannel,
              servername: targetHost,
            });
            socketToCleanup = tlsSocket;
            return tlsSocket;
          }
          const rawSock = sshChannel as unknown as import("node:net").Socket & {
            setTimeout?: (...args: unknown[]) => unknown;
            setNoDelay?: (...args: unknown[]) => unknown;
            setKeepAlive?: (...args: unknown[]) => unknown;
          };
          if (typeof rawSock.setTimeout !== "function") {
            rawSock.setTimeout = () => rawSock;
          }
          if (typeof rawSock.setNoDelay !== "function") {
            rawSock.setNoDelay = () => rawSock;
          }
          if (typeof rawSock.setKeepAlive !== "function") {
            rawSock.setKeepAlive = () => rawSock;
          }
          return rawSock;
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;

          const status = res.statusCode || 502;
          const statusText = res.statusMessage || "";
          if (status >= 400) {
            console.warn(
              `[Saudi SSH Tunnel] Upstream HTTP ${status} for ${method} ${url.origin}${url.pathname} (server=${String(res.headers["server"] || "-")})`,
            );
          }
          const rawBuf = Buffer.concat(chunks);
          const contentEncoding =
            typeof res.headers["content-encoding"] === "string"
              ? res.headers["content-encoding"]
              : undefined;
          const decodedBuf = decompressBody(rawBuf, contentEncoding);

          const outHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            const lower = k.toLowerCase();
            // Strip transport & encoding headers after decompressing
            if (
              lower === "transfer-encoding" ||
              lower === "connection" ||
              lower === "keep-alive" ||
              lower === "content-encoding" ||
              lower === "content-length"
            ) {
              continue;
            }
            if (Array.isArray(v)) {
              for (const item of v) {
                outHeaders.append(k, item);
              }
            } else {
              outHeaders.set(k, v);
            }
          }

          cleanup();

          const isNullBodyStatus =
            status === 204 || status === 205 || status === 304 || method === "HEAD";
          resolve(
            new Response(
              isNullBodyStatus ? null : new Uint8Array(decodedBuf),
              {
                status,
                statusText,
                headers: outHeaders,
              },
            ),
          );
        });
        res.on("error", (err) => fail(err));
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`Saudi SSH upstream timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      clearTimeout(timer);
      req.destroy(new Error("Request aborted"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("close", () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    });

    req.on("error", (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fail(err);
    });

    if (bodyBuf && bodyBuf.length > 0 && method !== "GET" && method !== "HEAD") {
      req.write(bodyBuf);
    }
    req.end();
  });
}

/**
 * Drop-in replacement for fetch() that tunnels requests through the Saudi SSH server
 * (SAUDI_SSH_HOST / SAUDI_SSH_USER / SAUDI_SSH_PASSWORD) whenever credentials are set in env.
 * Falls back to direct fetch() if SAUDI_SSH_PASSWORD / SAUDI_SSH_PRIVATE_KEY are not set.
 */
export async function saudiFetch(
  input: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const config = getSaudiSshConfig();
  if (!config) {
    return fetch(input, init);
  }

  let currentUrl = input instanceof URL ? input : new URL(input);
  let method = (init.method || "GET").toUpperCase();
  const headers = normalizeHeaders(init.headers);
  let bodyBuf = await normalizeBody(init.body);
  const redirectMode = init.redirect || "follow";

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await requestOnceViaSsh(
      config,
      currentUrl,
      method,
      headers,
      bodyBuf,
      DEFAULT_TIMEOUT_MS,
      init.signal,
    );

    const isRedirect =
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308;

    if (!isRedirect || redirectMode === "manual") {
      return res;
    }

    const location = res.headers.get("location");
    if (!location || hop === MAX_REDIRECTS) {
      return res;
    }

    currentUrl = new URL(location, currentUrl);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      bodyBuf = null;
      delete headers["content-type"];
      delete headers["Content-Type"];
      delete headers["content-length"];
      delete headers["Content-Length"];
    }
  }

  throw new Error("Too many redirects");
}

/**
 * Reusable proxy helper for Nice One static/image/manifest/api pass-through routes
 * so every niceonesa.com endpoint exits via the Saudi SSH IP.
 */
export async function proxyNiceOnePathViaSaudi(
  request: Request,
  upstreamUrl: string,
  options: { cacheControl?: string } = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const bodyBuffer = hasBody ? await request.arrayBuffer() : undefined;

  const headers: Record<string, string> = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: request.headers.get("accept") || "*/*",
    Referer: "https://niceonesa.com/",
    Origin: "https://niceonesa.com",
  };

  for (const h of [
    "accept-language",
    "content-type",
    "cookie",
    "authorization",
    "x-oc-session",
    "verify-token",
    "x-oc-currency",
    "x-oc-merchant-id",
    "x-oc-restadmin-id",
    "x-oc-merchant-language",
    "platform",
    "versionnumber",
    "web-layout",
  ]) {
    let val: string | null | undefined = request.headers.get(h);
    if (val && h === "cookie") {
      val = sanitizeNiceOneCookie(val);
    }
    if (val) headers[h] = val;
  }

  try {
    const upstreamRes = await saudiFetch(upstreamUrl, {
      method,
      headers,
      body: bodyBuffer && bodyBuffer.byteLength > 0 ? bodyBuffer : undefined,
      cache: "no-store",
    });

    const outHeaders = new Headers();
    const contentType = upstreamRes.headers.get("content-type");
    if (contentType) outHeaders.set("Content-Type", contentType);

    if (options.cacheControl) {
      outHeaders.set("Cache-Control", options.cacheControl);
    } else {
      const upstreamCache = upstreamRes.headers.get("cache-control");
      outHeaders.set(
        "Cache-Control",
        upstreamCache || "no-store, no-cache, must-revalidate",
      );
    }

    const upstreamCookies = upstreamRes.headers.getSetCookie
      ? upstreamRes.headers.getSetCookie()
      : [upstreamRes.headers.get("set-cookie") || ""].filter(Boolean);
    for (const rawCookie of upstreamCookies) {
      const cleaned = rawCookie
        .replace(/;\s*Secure/gi, "")
        .replace(/;\s*SameSite=Strict/gi, "; SameSite=Lax")
        .replace(/;\s*Domain=[^;]+/gi, "");
      outHeaders.append("Set-Cookie", cleaned);
    }

    const isNullBody =
      upstreamRes.status === 204 ||
      upstreamRes.status === 205 ||
      upstreamRes.status === 304 ||
      method === "HEAD";
    const resBody = isNullBody ? null : await upstreamRes.arrayBuffer();

    return new Response(resBody, {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  } catch (err) {
    console.error("[Saudi Proxy Route] Error fetching:", upstreamUrl, err);
    return new Response("Bad Gateway", { status: 502 });
  }
}
