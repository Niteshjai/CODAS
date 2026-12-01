import { createHash } from 'node:crypto'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'

// White-label basics per organisation: logo, primary colour and email sender name.
//
// * Logo: PNG, JPEG or WebP, at most 200 KB, recognised by its file signature (the declared type
//   is ignored). SVG is refused because an SVG can carry script.
// * Primary colour: #rrggbb with at least 3:1 contrast (WCAG 2.x non-text contrast) against both
//   the light background (white) and the console's dark background, so buttons and links stay
//   visible in either theme. Text on the colour uses whichever of white or near-black reads better.
// * Sender name: 2–50 plain characters; it becomes "<name> via AssetMap" on AssetMap's address.

export const MAX_LOGO_BYTES = 200 * 1024
export const LIGHT_BACKGROUND = '#ffffff'
/** Approximates the console's dark-mode background token (oklch(0.16 0.02 270)) */
export const DARK_BACKGROUND = '#12131c'
export const MIN_CONTRAST = 3

const SENDER = /^[\p{L}\p{N}][\p{L}\p{N} .,&'()-]{0,48}[\p{L}\p{N}.)]$/u

export interface Branding {
  primaryColor: string | null
  /** Text colour to put on the primary colour */
  primaryForeground: string | null
  emailSenderName: string | null
  logo: { contentType: string; sha256: string; updatedAt: string } | null
  updatedAt: string | null
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

export function foregroundFor(hex: string): string {
  return contrastRatio(hex, '#ffffff') >= contrastRatio(hex, '#0a0a0a') ? '#ffffff' : '#0a0a0a'
}

export function validatePrimaryColor(raw: unknown): string {
  if (typeof raw !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(raw)) throw new ApiError(400, 'VALIDATION_ERROR', 'Primary colour must look like #1a2b3c')
  const hex = raw.toLowerCase()
  const light = contrastRatio(hex, LIGHT_BACKGROUND)
  const dark = contrastRatio(hex, DARK_BACKGROUND)
  if (light < MIN_CONTRAST || dark < MIN_CONTRAST) {
    throw new ApiError(400, 'LOW_CONTRAST', `This colour is hard to see in ${light < MIN_CONTRAST ? 'light' : 'dark'} mode. Choose a mid-tone colour with at least ${MIN_CONTRAST}:1 contrast against both backgrounds.`, {
      contrastLight: Math.round(light * 100) / 100, contrastDark: Math.round(dark * 100) / 100, minimum: MIN_CONTRAST,
    })
  }
  return hex
}

export function validateSenderName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : ''
  if (!SENDER.test(name)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Sender name must be 2–50 letters, numbers, spaces or . , & \' ( ) -')
  }
  return name
}

/** Content type from the file signature, or null if it is not an accepted image. */
export function sniffImage(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return null
}

export function validateLogo(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' {
  if (!buf.length) throw new ApiError(400, 'VALIDATION_ERROR', 'The logo file is empty')
  if (buf.length > MAX_LOGO_BYTES) throw new ApiError(413, 'LOGO_TOO_LARGE', `The logo must be at most ${MAX_LOGO_BYTES / 1024} KB`)
  const type = sniffImage(buf)
  if (!type) throw new ApiError(415, 'UNSUPPORTED_IMAGE', 'The logo must be a PNG, JPEG or WebP image (SVG is not accepted)')
  return type
}

export async function getBranding(client: pg.PoolClient, orgId: string): Promise<Branding> {
  const r = (await client.query(
    `SELECT primary_color, email_sender_name, logo_content_type, logo_sha256, updated_at FROM b2b.org_branding WHERE org_id = $1`, [orgId])).rows[0]
  if (!r) return { primaryColor: null, primaryForeground: null, emailSenderName: null, logo: null, updatedAt: null }
  const updatedAt = new Date(r.updated_at).toISOString()
  return {
    primaryColor: r.primary_color, primaryForeground: r.primary_color ? foregroundFor(r.primary_color) : null,
    emailSenderName: r.email_sender_name,
    logo: r.logo_content_type ? { contentType: r.logo_content_type, sha256: r.logo_sha256, updatedAt } : null,
    updatedAt,
  }
}

export async function getLogo(client: pg.PoolClient, orgId: string): Promise<{ data: Buffer; contentType: string; sha256: string } | null> {
  const r = (await client.query(`SELECT logo, logo_content_type, logo_sha256 FROM b2b.org_branding WHERE org_id = $1 AND logo IS NOT NULL`, [orgId])).rows[0]
  return r ? { data: r.logo, contentType: r.logo_content_type, sha256: r.logo_sha256 } : null
}

type Actor = { memberId: string; requestId?: string; sourceIp?: string | null }

export async function updateBranding(
  client: pg.PoolClient, orgId: string,
  input: { primaryColor?: string | null; emailSenderName?: string | null }, actor: Actor,
): Promise<Branding> {
  const color = input.primaryColor === undefined ? undefined : input.primaryColor === null ? null : validatePrimaryColor(input.primaryColor)
  const sender = input.emailSenderName === undefined ? undefined : input.emailSenderName === null ? null : validateSenderName(input.emailSenderName)
  await client.query(`
    INSERT INTO b2b.org_branding (org_id, primary_color, email_sender_name, updated_by) VALUES ($1, $2, $3, $4)
    ON CONFLICT (org_id) DO UPDATE SET
      primary_color = CASE WHEN $5 THEN EXCLUDED.primary_color ELSE b2b.org_branding.primary_color END,
      email_sender_name = CASE WHEN $6 THEN EXCLUDED.email_sender_name ELSE b2b.org_branding.email_sender_name END,
      updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
  [orgId, color ?? null, sender ?? null, actor.memberId, color !== undefined, sender !== undefined])
  await appendAuditEvent(client, orgId, {
    action: 'branding.updated', actorType: 'member', actorId: actor.memberId, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
    resourceType: 'organization', resourceId: orgId,
    metadata: { primaryColor: color === undefined ? 'unchanged' : color ?? 'cleared', senderName: sender === undefined ? 'unchanged' : sender === null ? 'cleared' : 'set' },
  })
  return getBranding(client, orgId)
}

export async function setLogo(client: pg.PoolClient, orgId: string, data: Buffer | null, actor: Actor): Promise<Branding> {
  const type = data ? validateLogo(data) : null
  const sha256 = data ? createHash('sha256').update(data).digest('hex') : null
  await client.query(`
    INSERT INTO b2b.org_branding (org_id, logo, logo_content_type, logo_sha256, updated_by) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (org_id) DO UPDATE SET logo = EXCLUDED.logo, logo_content_type = EXCLUDED.logo_content_type,
      logo_sha256 = EXCLUDED.logo_sha256, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
  [orgId, data, type, sha256, actor.memberId])
  await appendAuditEvent(client, orgId, {
    action: data ? 'branding.logo_updated' : 'branding.logo_removed', actorType: 'member', actorId: actor.memberId,
    requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null, resourceType: 'organization', resourceId: orgId,
    metadata: data ? { contentType: type, bytes: data.length } : {},
  })
  return getBranding(client, orgId)
}
