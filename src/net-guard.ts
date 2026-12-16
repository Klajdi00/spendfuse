// Outbound HTTP for the x402 rail, with a network guard. The agent chooses
// the URL, so the guard must not become a way to reach the machine it runs
// on or its private network (cloud metadata, admin panels, databases).
//
// - Private, loopback, link-local and other special addresses are refused
//   unless private networking is allowed (simulation mode / local tests).
// - The check runs on the address actually connected to (a custom DNS
//   lookup), so a host name that resolves to a private address, or that
//   changes its answer between check and connect, is still refused.
// - One request per call, no automatic redirects: the caller follows them
//   hop by hop and checks every new URL against the policy.

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 96], // unspecified, loopback, old IPv4-compatible (::7f00:1)
  ["2002::", 16], // 6to4 (embeds an IPv4 address)
  ["64:ff9b::", 96], // NAT64 (can reach IPv4 private space)
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // old site-local
  ["ff00::", 8], // multicast
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

/** True for an address the guard must never connect to on the agent's behalf. */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  const family = isIP(ip);
  if (family === 4) return BLOCKED.check(ip, "ipv4");
  if (family !== 6) return true; // not an address at all: refuse
  // IPv4-mapped / -compatible IPv6 (::ffff:10.0.0.1, ::ffff:a00:1): judge the IPv4 inside.
  const mapped = /^(?:0{0,4}:){0,5}(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return BLOCKED.check(mapped[1], "ipv4");
  const hexMapped = /^(?:0{0,4}:){0,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return BLOCKED.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, "ipv4");
  }
  return BLOCKED.check(ip, "ipv6");
}

export class BlockedAddressError extends Error {
  constructor(host: string) {
    super(
      `${host} is on a private or local network. The guard only fetches public internet addresses.`,
    );
    this.name = "BlockedAddressError";
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/** A DNS lookup that refuses any answer pointing at a blocked address. */
function guardedLookup(
  hostname: string,
  options: { all?: boolean; family?: number | string },
  callback: LookupCallback,
): void {
  dnsLookup(hostname, { ...options, all: true } as never, (err, addresses) => {
    if (err) {
      callback(err, "");
      return;
    }
    const list = addresses as unknown as LookupAddress[];
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      callback(new BlockedAddressError(hostname) as NodeJS.ErrnoException, "");
      return;
    }
    if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  });
}

export interface RawResponse {
  status: number;
  headers: Headers;
  /** The Location header of a redirect, or null. */
  location: string | null;
  text: string;
  truncated: boolean;
}

export interface SendOptions {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** Most characters of the answer kept. */
  maxChars: number;
  /** When false, private and local addresses are refused. */
  allowPrivateNetwork: boolean;
}

function toHeaders(res: IncomingMessage): Headers {
  const headers = new Headers();
  const raw = res.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try {
      headers.append(raw[i], raw[i + 1]);
    } catch {
      // A header the WHATWG Headers class refuses is dropped, not fatal.
    }
  }
  return headers;
}

/** One HTTP(S) request, no redirects followed. Throws on network errors. */
export function sendOnce(url: URL, options: SendOptions): Promise<RawResponse> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!options.allowPrivateNetwork && isIP(host) && isBlockedAddress(host)) {
    return Promise.reject(new BlockedAddressError(host));
  }
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined) {
    headers["Content-Length"] = String(Buffer.byteLength(options.body));
  }
  // Bytes kept: enough for maxChars of UTF-8 text, then the answer is cut.
  const maxBytes = options.maxChars * 4;
  return new Promise<RawResponse>((resolve, reject) => {
    const req = send(
      url,
      {
        method: options.method,
        headers,
        signal: options.signal,
        ...(options.allowPrivateNetwork ? {} : { lookup: guardedLookup as never }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on("data", (chunk: Buffer) => {
          if (truncated) return;
          if (size + chunk.length > maxBytes) {
            chunks.push(chunk.subarray(0, maxBytes - size));
            size = maxBytes;
            truncated = true;
            res.destroy();
            finish();
            return;
          }
          chunks.push(chunk);
          size += chunk.length;
        });
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          let text = Buffer.concat(chunks).toString("utf8");
          if (text.length > options.maxChars) {
            text = text.slice(0, options.maxChars);
            truncated = true;
          }
          const location = res.headers.location;
          resolve({
            status: res.statusCode ?? 0,
            headers: toHeaders(res),
            location: typeof location === "string" ? location : null,
            text,
            truncated,
          });
        };
        res.on("end", finish);
        res.on("error", (error) => {
          if (!done) {
            done = true;
            reject(error);
          }
        });
        res.on("close", () => {
          if (!done) {
            done = true;
            reject(new Error("The connection closed before the answer was complete."));
          }
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}
