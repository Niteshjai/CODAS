import { BlockList, isIP } from 'node:net'

// Optional per-key IP allowlist, as CIDRs (a bare address means a single host).
// IPv4-mapped IPv6 addresses (::ffff:203.0.113.7) are matched as IPv4.

export class CidrError extends Error {
  constructor(public readonly value: string) { super(`Invalid IP or CIDR: ${value}`); this.name = 'CidrError' }
}

/** Validate and normalise ("203.0.113.7" -> "203.0.113.7/32"). Throws CidrError. */
export function normaliseCidrs(values: string[]): string[] {
  if (values.length > 50) throw new CidrError('more than 50 entries')
  return [...new Set(values.map(v => {
    const [addr, bits, ...extra] = v.trim().split('/')
    const family = isIP(addr)
    if (!family || extra.length) throw new CidrError(v)
    const max = family === 4 ? 32 : 128
    const prefix = bits === undefined ? max : Number(bits)
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || (bits !== undefined && !/^\d+$/.test(bits))) throw new CidrError(v)
    if (prefix < (family === 4 ? 8 : 32)) throw new CidrError(`${v} (too broad)`)
    return `${addr.toLowerCase()}/${prefix}`
  }))]
}

export function ipAllowed(ip: string | undefined, cidrs: string[]): boolean {
  if (!cidrs.length) return true
  if (!ip) return false
  const address = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip
  const family = isIP(address)
  if (!family) return false
  const list = new BlockList()
  for (const cidr of cidrs) {
    const [addr, bits] = cidr.split('/')
    const f = isIP(addr)
    if (f) list.addSubnet(addr, Number(bits), f === 4 ? 'ipv4' : 'ipv6')
  }
  return list.check(address, family === 4 ? 'ipv4' : 'ipv6')
}
