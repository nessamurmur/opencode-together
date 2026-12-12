import { expect, test } from "bun:test"
import { type Address, classify } from "../src/tui/address.ts"

test.each<[string, Address]>([
  // Loopback
  ["http://127.0.0.1:4096", "loopback"],
  ["http://127.255.255.254:4096", "loopback"],
  ["http://localhost:4096/", "loopback"],
  ["http://LOCALHOST:4096", "loopback"],
  ["http://[::1]:4096", "loopback"],
  ["https://127.0.0.1:4096", "loopback"],
  ["http://[::ffff:127.0.0.1]:4096", "loopback"],
  // RFC 1918, edges included
  ["http://10.0.0.5:4096", "private"],
  ["http://10.255.255.255", "private"],
  ["http://172.16.0.1:4096", "private"],
  ["http://172.31.255.255:4096", "private"],
  ["http://192.168.1.5:4096", "private"],
  ["http://172.15.255.255:4096", "public"],
  ["http://172.32.0.0:4096", "public"],
  // Link-local
  ["http://169.254.10.20:4096", "private"],
  // IPv6 link-local needs an interface scope that a URL cannot carry
  ["http://[fe80::1]:4096", "unknown"],
  ["http://[febf:ffff::1]:4096", "unknown"],
  ["http://[fec0::1]:4096", "public"],
  // CGNAT, where Tailscale puts its addresses
  ["http://100.64.0.0:4096", "private"],
  ["http://100.101.102.103:4096", "private"],
  ["http://100.127.255.255:4096", "private"],
  ["http://100.63.255.255:4096", "public"],
  ["http://100.128.0.0:4096", "public"],
  // IPv6 unique-local
  ["http://[fd7a:115c:a1e0::1]:4096", "private"],
  ["http://[fc00::1]:4096", "private"],
  ["http://[fe00::1]:4096", "public"],
  // IPv4-mapped IPv6 goes by its IPv4 address
  ["http://[::ffff:10.0.0.1]:4096", "private"],
  ["http://[::ffff:a00:1]:4096", "private"],
  ["http://[::ffff:203.0.113.5]:4096", "public"],
  // Tailscale names
  ["http://host.example.ts.net:4096", "private"],
  ["http://Host.Example.TS.NET:4096", "private"],
  ["http://a.ts.net", "private"],
  ["http://ts.net:4096", "unknown"],
  ["http://host.example.ts.net.:4096", "unknown"],
  ["http://evil-ts.net:4096", "unknown"],
  ["http://ts.net.example.com:4096", "unknown"],
  ["http://host.example.ts.net.example.com", "unknown"],
  ["http://-host.ts.net", "unknown"],
  ["http://a..host.ts.net", "unknown"],
  // Public
  ["http://203.0.113.5:4096", "public"],
  ["http://198.51.100.7", "public"],
  ["http://[2001:db8::1]:4096", "public"],
  ["http://192.0.2.1", "public"],
  // HTTPS goes anywhere
  ["https://203.0.113.5:4096", "https"],
  ["https://pair.example.com/", "https"],
  ["HTTPS://pair.example.com", "https"],
  ["https://192.168.1.5:4096", "https"],
  // Other names and anything malformed or written to look like something else
  ["http://example.com:4096", "unknown"],
  ["http://devbox:4096", "unknown"],
  ["http://010.0.0.1:4096", "unknown"],
  ["http://0x7f.0.0.1:4096", "unknown"],
  ["http://167772161:4096", "unknown"],
  ["http://10.1:4096", "unknown"],
  ["http://192.168.1.256:4096", "unknown"],
  ["http://192.168.1.5.:4096", "unknown"],
  ["http://user:pass@192.168.1.5:4096", "unknown"],
  ["http://192.168.1.5@203.0.113.5:4096", "unknown"],
  ["https://user@pair.example.com", "unknown"],
  ["http://192.168.1.5\\@203.0.113.5", "unknown"],
  ["http://192.168.1.5:99999", "unknown"],
  ["http://[fe80::1%25eth0]:4096", "unknown"],
  ["http://[::ffff:010.0.0.1]:4096", "unknown"],
  ["http://[::]:4096", "unknown"],
  ["http://0.0.0.0:4096", "unknown"],
  ["http://", "unknown"],
  ["192.168.1.5:4096", "unknown"],
  ["ftp://192.168.1.5", "unknown"],
  [" http://192.168.1.5", "unknown"],
  ["not a url", "unknown"],
  ["", "unknown"],
])("%s is %s", (url, expected) => {
  expect(classify(url)).toBe(expected)
})
