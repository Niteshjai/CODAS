// RFC 6238 TOTP (SHA-1, 30 s, 6 digits), matching the gateway, for driving sign-in in tests.
import { createHmac } from 'node:crypto'

function base32Decode(s: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of s.replace(/[\s=]/g, '').toUpperCase()) {
    const i = alphabet.indexOf(ch)
    if (i < 0) throw new Error('invalid base32')
    value = ((value << 5) | i) & 0xffff
    bits += 5
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8 }
  }
  return Buffer.from(out)
}

export const stepNow = () => Math.floor(Date.now() / 1000 / 30)

export function totp(secret: string, step = stepNow()): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = createHmac('sha1', base32Decode(secret)).update(msg).digest()
  const o = h[h.length - 1] & 0x0f
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]
  return String(n % 1_000_000).padStart(6, '0')
}

/** Each code works once: wait for the next 30-second step after `usedStep`. */
export async function nextCode(secret: string, usedStep: number): Promise<{ code: string; step: number }> {
  while (stepNow() <= usedStep) await new Promise(r => setTimeout(r, 500))
  const step = stepNow()
  return { code: totp(secret, step), step }
}
