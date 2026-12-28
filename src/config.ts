import { isIP } from "node:net";

/**
 * Where the HTTP server listens.
 *
 * - `PORT`: TCP port (1-65535), default 3000.
 * - `HOST`: bind address. Default: `127.0.0.1` (only this machine).
 *   `localhost` / `127.0.0.1` / `::1` = only this machine,
 *   a concrete IP (e.g. `192.168.1.10`) = only that interface,
 *   `0.0.0.0` = all IPv4, `::` or `*` = all interfaces.
 */
export interface ServerConfig {
  port: number;
  host: string;
}

export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = "127.0.0.1";

const HOSTNAME_RE =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export function parsePort(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (value === "") return DEFAULT_PORT;
  if (!/^\d+$/.test(value))
    throw new Error(
      `Invalid PORT "${value}": must be a number between 1 and 65535`,
    );
  const port = Number(value);
  if (port < 1 || port > 65535)
    throw new Error(`Invalid PORT "${value}": must be between 1 and 65535`);
  return port;
}

export function parseHost(raw: string | undefined): string {
  let value = raw?.trim() ?? "";
  if (value === "") return DEFAULT_HOST;
  if (value === "*") return "::";
  // Allow bracketed IPv6 like "[::1]"
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (isIP(value) === 0 && !HOSTNAME_RE.test(value)) {
    throw new Error(
      `Invalid HOST "${value}": must be an IP address or hostname`,
    );
  }
  return value;
}

export function loadServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  return { port: parsePort(env["PORT"]), host: parseHost(env["HOST"]) };
}

/**
 * `ENCRYPTED_ONLY=true` refuses everything that does not arrive through `/e`, for servers behind a CDN. A typo must not leave them open.
 */
export function isEncryptedOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["ENCRYPTED_ONLY"]?.trim().toLowerCase() ?? "";
  if (["true", "1"].includes(value)) return true;
  if (["", "false", "0"].includes(value)) return false;
  throw new Error(`Invalid ENCRYPTED_ONLY "${value}": must be true or false`);
}

/**
 * `TRUSTED_PROXIES=10.0.0.0/8,192.168.1.5`: only these may name the address of a client.
 * Behind a proxy without it, all clients share the limit for one address.
 */
export function trustedProxies(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = (env["TRUSTED_PROXIES"] ?? "").split(",").map((value) => value.trim()).filter((value) => value !== "");
  for (const value of values) {
    const [address = "", bits, ...rest] = value.split("/");
    const longest = isIP(address) === 4 ? 32 : 128;
    if (isIP(address) === 0 || rest.length > 0 || (bits !== undefined && !(/^\d{1,3}$/.test(bits) && Number(bits) >= 1 && Number(bits) <= longest)))
      throw new Error(`Invalid TRUSTED_PROXIES "${value}": must be an IP address or a network like 10.0.0.0/8`);
  }
  return values;
}

/** Database file: `DB_PATH`, default `agentboard.db` in the working directory. */
export function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  const value = env["DB_PATH"] ?? "";
  return value === "" ? "agentboard.db" : value;
}

/** True if the server is reachable from other machines (not loopback only). */
export function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

/** Browser-usable base URL for the configured listen address. */
export function localBaseUrl(config: ServerConfig): string {
  const host = isWildcardHost(config.host) ? "localhost" : config.host;
  const urlHost = isIP(host) === 6 ? `[${host}]` : host;
  return `http://${urlHost}:${String(config.port)}`;
}

/** Human-readable description of the bind address for the startup banner. */
export function describeBinding(host: string): string {
  if (host === "::") return "all interfaces";
  if (host === "0.0.0.0") return "all IPv4 interfaces";
  return host;
}
