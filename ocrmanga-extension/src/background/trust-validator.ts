import { PORT_NAME } from "@shared/protocol";
import type { StructuredError } from "@shared/types";

export interface PermissionChecker {
  contains(origins: string[]): Promise<boolean>;
}

const DEFAULT_PERMISSION_CHECKER: PermissionChecker = {
  async contains(origins: string[]): Promise<boolean> {
    if (typeof chrome === "undefined" || !chrome.permissions?.contains) {
      return false;
    }
    return chrome.permissions.contains({ origins });
  },
};

export class TrustValidationError extends Error {
  readonly structured: StructuredError;

  constructor(structured: StructuredError) {
    super(structured.message);
    this.name = "TrustValidationError";
    this.structured = structured;
  }
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateOrReservedIpv4(octets: number[]): boolean {
  if (octets.length !== 4 || octets.some((n) => n < 0 || n > 255 || Number.isNaN(n))) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && octets[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && octets[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking 198.18.0.0/15
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseDottedIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return octets;
}

function isBlockedIpv6(host: string): boolean {
  const raw = host.slice(1, -1).toLowerCase();
  const zoneIdx = raw.indexOf("%");
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;

  if (addr === "::" || addr === "::1" || addr === "0:0:0:0:0:0:0:1" || addr === "0:0:0:0:0:0:0:0") {
    return true;
  }

  // IPv4-mapped IPv6 (dotted or hex form normalized by URL parser)
  if (addr.startsWith("::ffff:")) {
    const tail = addr.slice(7);
    const dotted = parseDottedIpv4(tail);
    if (dotted) {
      return isPrivateOrReservedIpv4(dotted);
    }
    const hexParts = tail.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        const octets = [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
        return isPrivateOrReservedIpv4(octets);
      }
    }
    return true;
  }

  // Unique local fc00::/7 (fc.. or fd..) and link-local fe80::/10 (fe8..feb)
  const firstSegment = addr.split(":")[0] || "0";
  const firstWord = Number.parseInt(firstSegment, 16);
  if (Number.isNaN(firstWord)) {
    return true;
  }
  if ((firstWord & 0xfe00) === 0xfc00) {
    return true;
  }
  if ((firstWord & 0xffc0) === 0xfe80) {
    return true;
  }
  if ((firstWord & 0xff00) === 0xff00) {
    return true; // multicast
  }
  return false;
}

export function isPrivateOrReservedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) {
    return true;
  }
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }

  if (host.startsWith("[") && host.endsWith("]")) {
    return isBlockedIpv6(host);
  }

  // Reject unnormalized integer/hex/octal IPv4 literals just in case
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) {
    return true;
  }

  const ipv4 = parseDottedIpv4(host);
  if (ipv4) {
    return isPrivateOrReservedIpv4(ipv4);
  }

  return false;
}

/**
 * Validates that a remote image source URL is safe to fetch from the service worker:
 * - Only http: or https:
 * - No embedded credentials
 * - Blocks loopback, private-network, link-local, metadata, and internal hostnames
 */
export function validateSourceUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TrustValidationError({
      category: "INVALID_INPUT",
      message: "Malformed image source URL",
      retryable: false,
    });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: `Unsupported image URL scheme: ${parsed.protocol}`,
      retryable: false,
    });
  }

  if (parsed.username || parsed.password) {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: "Image source URL must not contain embedded credentials",
      retryable: false,
    });
  }

  if (isPrivateOrReservedHost(parsed.hostname)) {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: `Blocked private or loopback destination host: ${parsed.hostname}`,
      retryable: false,
    });
  }

  return parsed;
}

export function toOriginMatchPattern(url: URL): string {
  return `${url.protocol}//${url.hostname}/*`;
}

export async function assertOriginPermitted(
  url: URL,
  checker: PermissionChecker = DEFAULT_PERMISSION_CHECKER
): Promise<void> {
  const pattern = toOriginMatchPattern(url);
  const granted = await checker.contains([pattern]);
  if (!granted) {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: `Host permission not granted for ${pattern}`,
      retryable: false,
    });
  }
}

export async function validatePortSender(
  port: chrome.runtime.Port,
  checker: PermissionChecker = DEFAULT_PERMISSION_CHECKER
): Promise<{ tabId: number; frameId: number; origin: string }> {
  if (port.name !== PORT_NAME) {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: `Rejected unexpected Port channel: ${port.name}`,
      retryable: false,
    });
  }
  const sender = port.sender;
  if (!sender || sender.id !== chrome.runtime.id) {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: "Rejected Port from foreign extension or unknown sender",
      retryable: false,
    });
  }

  const senderUrlStr = sender.url ?? sender.origin;
  if (!senderUrlStr) {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: "Rejected Port sender without verifiable URL/origin",
      retryable: false,
    });
  }

  let senderUrl: URL;
  try {
    senderUrl = new URL(senderUrlStr);
  } catch {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: "Rejected Port sender with malformed URL",
      retryable: false,
    });
  }

  // Trusted extension page (e.g., popup/options/test harness)
  if (senderUrl.protocol === "chrome-extension:" && senderUrl.host === chrome.runtime.id) {
    return {
      tabId: sender.tab?.id ?? -1,
      frameId: sender.frameId ?? 0,
      origin: senderUrl.origin,
    };
  }

  // Content script in a web tab: must have a tab ID and granted origin permission
  if (sender.tab?.id === undefined) {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: "Rejected non-extension Port sender without tab context",
      retryable: false,
    });
  }
  if (senderUrl.protocol !== "https:" && senderUrl.protocol !== "http:") {
    throw new TrustValidationError({
      category: "PERMISSION",
      message: `Rejected Port sender from unsupported scheme: ${senderUrl.protocol}`,
      retryable: false,
    });
  }

  await assertOriginPermitted(senderUrl, checker);

  return {
    tabId: sender.tab.id,
    frameId: sender.frameId ?? 0,
    origin: senderUrl.origin,
  };
}
