import { lookup } from 'dns/promises'
import net from 'net'

// Partner-supplied webhook URLs must not reach internal services (SSRF).
// Checked at registration, and enforced again at connect time by the delivery transport's DNS
// lookup (transport.ts), so a hostname that re-resolves to an internal address (DNS rebinding)
// cannot be reached between the check and the request.

const blockedRanges = new net.BlockList()
blockedRanges.addSubnet('0.0.0.0', 8, 'ipv4')
blockedRanges.addSubnet('10.0.0.0', 8, 'ipv4')
blockedRanges.addSubnet('100.64.0.0', 10, 'ipv4')
blockedRanges.addSubnet('127.0.0.0', 8, 'ipv4')
blockedRanges.addSubnet('169.254.0.0', 16, 'ipv4') // link-local + cloud metadata
blockedRanges.addSubnet('172.16.0.0', 12, 'ipv4')
blockedRanges.addSubnet('192.168.0.0', 16, 'ipv4')
blockedRanges.addSubnet('224.0.0.0', 4, 'ipv4')
blockedRanges.addSubnet('240.0.0.0', 4, 'ipv4')
blockedRanges.addAddress('::', 'ipv6')
blockedRanges.addAddress('::1', 'ipv6')
blockedRanges.addSubnet('fc00::', 7, 'ipv6')
blockedRanges.addSubnet('fe80::', 10, 'ipv6')
// Reserved, benchmarking and documentation IPv4 ranges
blockedRanges.addSubnet('192.0.0.0', 24, 'ipv4')
blockedRanges.addSubnet('192.0.2.0', 24, 'ipv4')
blockedRanges.addSubnet('198.18.0.0', 15, 'ipv4')
blockedRanges.addSubnet('198.51.100.0', 24, 'ipv4')
blockedRanges.addSubnet('203.0.113.0', 24, 'ipv4')
// IPv6 forms that can carry an IPv4 address: mapped (any notation), NAT64, 6to4; plus discard/doc
blockedRanges.addSubnet('::ffff:0:0', 96, 'ipv6')
blockedRanges.addSubnet('64:ff9b::', 96, 'ipv6')
blockedRanges.addSubnet('2002::', 16, 'ipv6')
blockedRanges.addSubnet('100::', 64, 'ipv6')
blockedRanges.addSubnet('2001:db8::', 32, 'ipv6')

export function isBlockedAddress(address: string, family: number): boolean {
  // IPv4-mapped IPv6 (::ffff:10.0.0.1) must be checked as IPv4
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (mapped) return blockedRanges.check(mapped[1], 'ipv4')
  return blockedRanges.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

export async function assertSafeWebhookUrl(rawUrl: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('Invalid webhook URL')
  }
  if (url.protocol !== 'https:') {
    throw new Error('Webhook URL must use https')
  }

  const host = url.hostname.replace(/^\[|\]$/g, '')            // IPv6 literals come bracketed
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await lookup(host, { all: true })
  if (addresses.length === 0 || addresses.some(a => isBlockedAddress(a.address, a.family))) {
    throw new Error('Webhook URL resolves to a disallowed address')
  }
  return url
}
