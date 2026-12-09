'use strict';
/**
 * LAN-only source address filter for the LAN server (ADR 0004, security rule 3).
 *
 * Allowed: 10/8, 172.16/12, 192.168/16, 169.254/16 (link-local), 127/8 (loopback),
 * IPv6 ::1 (loopback), fc00::/7 (ULA) and fe80::/10 (link-local), plus IPv4-mapped IPv6
 * forms of the IPv4 ranges (::ffff:192.168.1.5). Everything else is refused.
 */
const net = require('net');

const v4 = new net.BlockList();
v4.addSubnet('10.0.0.0', 8, 'ipv4');
v4.addSubnet('172.16.0.0', 12, 'ipv4');
v4.addSubnet('192.168.0.0', 16, 'ipv4');
v4.addSubnet('169.254.0.0', 16, 'ipv4');
v4.addSubnet('127.0.0.0', 8, 'ipv4');

const v6 = new net.BlockList();
v6.addAddress('::1', 'ipv6');
v6.addSubnet('fc00::', 7, 'ipv6');
v6.addSubnet('fe80::', 10, 'ipv6');

/** Normalizes a socket address: drops the IPv6 zone ID and unwraps IPv4-mapped IPv6. */
function normalize(addr) {
  let a = String(addr || '').trim();
  const pct = a.indexOf('%');
  if (pct >= 0) a = a.slice(0, pct);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(a);
  if (mapped) a = mapped[1];
  return a;
}

/** True when the address is a private / link-local / loopback address. */
function isPrivateAddress(addr) {
  const a = normalize(addr);
  if (net.isIPv4(a)) return v4.check(a, 'ipv4');
  if (net.isIPv6(a)) return v6.check(a, 'ipv6');
  return false;
}

module.exports = { isPrivateAddress, normalize };
