import dns from "node:dns";
import net from "node:net";

// What kind of address a host is: the Key Vault link refuses link-local (cloud metadata at
// 169.254.169.254) and unspecified addresses, and the login trusts a proxy on loopback.
// Output destinations are not checked: the dashboard marks the unlikely ones
// (public/ts/core/output-advice.ts).

const blocked = new net.BlockList();
blocked.addSubnet("169.254.0.0", 16, "ipv4");
blocked.addSubnet("0.0.0.0", 8, "ipv4");
blocked.addAddress("100.100.100.200", "ipv4"); // Alibaba Cloud metadata
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addAddress("::", "ipv6");
blocked.addAddress("fd00:ec2::254", "ipv6"); // AWS IMDS over IPv6

const loopback = new net.BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

const LOOKUP_TIMEOUT_MS = 3000;

export type AddressClass = "blocked" | "loopback" | "other";

export function classifyAddress(address: string): AddressClass {
  const family = net.isIP(address) === 6 ? "ipv6" : "ipv4";
  if (blocked.check(address, family)) return "blocked";
  if (loopback.check(address, family)) return "loopback";
  return "other";
}

export async function resolveAddresses(host: string): Promise<string[]> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (net.isIP(bare)) return [bare];
  try {
    const results = await Promise.race([
      dns.promises.lookup(bare, { all: true }),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("lookup timeout")),
          LOOKUP_TIMEOUT_MS,
        ).unref(),
      ),
    ]);
    return results.map((r) => r.address);
  } catch {
    return [];
  }
}
