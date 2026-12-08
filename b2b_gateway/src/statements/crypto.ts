import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { decryptField, encryptField } from '../crypto/fieldCrypto.js'
import type { TenantContext } from '../tenancy/context.js'

// Envelope encryption of statement files (ADR 0014).
//
//   data key (DEK)  32 random bytes per statement. Wrapped by the active field key (fieldCrypto, so
//                   key rotation re-wraps it: statements.dek_enc is in the encrypted-column registry)
//                   with AAD "statements.dek:<org>:<env>:<statement>".
//   blob chunks     AES-256-GCM under the DEK, 1 MiB per chunk, random 12-byte IV per chunk, AAD
//                   "statement:<org>:<env>:<statement>:<kind>:<page>:<chunk>". A chunk moved to another
//                   statement, tenant, kind, page or position fails authentication.
// Deleting a statement deletes its wrapped DEK with it: the ciphertext that might survive in a
// backup is unreadable without it.

export const CHUNK_BYTES = 1024 * 1024

export type BlobKind = 'original' | 'extract' | 'page_render'

const dekAad = (ctx: TenantContext, statementId: string) => `statements.dek:${ctx.orgId}:${ctx.environment}:${statementId}`
export const blobAad = (ctx: TenantContext, statementId: string, kind: BlobKind, page: number, chunk: number) =>
  `statement:${ctx.orgId}:${ctx.environment}:${statementId}:${kind}:${page}:${chunk}`
export const narrationAad = (ctx: TenantContext, rowId: string) => `statement_transactions.narration:${ctx.orgId}:${ctx.environment}:${rowId}`
export const referenceAad = (ctx: TenantContext, rowId: string) => `statement_transactions.reference:${ctx.orgId}:${ctx.environment}:${rowId}`
export const merchantAad = (ctx: TenantContext, rowId: string) => `statement_transactions.merchant:${ctx.orgId}:${ctx.environment}:${rowId}`
export const analysisAad = (ctx: TenantContext, analysisId: string) => `statement_analysis.result:${ctx.orgId}:${ctx.environment}:${analysisId}`

export const integrityAad = (ctx: TenantContext, integrityId: string) => `statement_integrity.result:${ctx.orgId}:${ctx.environment}:${integrityId}`

export const newDataKey = (): Buffer => randomBytes(32)
export const wrapDataKey = (dek: Buffer, ctx: TenantContext, statementId: string): string => encryptField(dek.toString('base64'), dekAad(ctx, statementId))
export const unwrapDataKey = (token: string, ctx: TenantContext, statementId: string): Buffer => Buffer.from(decryptField(token, dekAad(ctx, statementId)), 'base64')

export interface SealedChunk { chunkNo: number; iv: Buffer; tag: Buffer; ciphertext: Buffer }

export function sealBlob(dek: Buffer, ctx: TenantContext, statementId: string, kind: BlobKind, page: number, data: Buffer): SealedChunk[] {
  const chunks: SealedChunk[] = []
  const total = Math.max(1, Math.ceil(data.length / CHUNK_BYTES))
  for (let chunkNo = 0; chunkNo < total; chunkNo++) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', dek, iv)
    cipher.setAAD(Buffer.from(blobAad(ctx, statementId, kind, page, chunkNo), 'utf8'))
    const ciphertext = Buffer.concat([cipher.update(data.subarray(chunkNo * CHUNK_BYTES, (chunkNo + 1) * CHUNK_BYTES)), cipher.final()])
    chunks.push({ chunkNo, iv, tag: cipher.getAuthTag(), ciphertext })
  }
  return chunks
}

export function openBlob(dek: Buffer, ctx: TenantContext, statementId: string, kind: BlobKind, page: number, chunks: SealedChunk[]): Buffer {
  const ordered = [...chunks].sort((a, b) => a.chunkNo - b.chunkNo)
  ordered.forEach((c, i) => { if (c.chunkNo !== i) throw new Error('BLOB_CHUNK_MISSING') })
  return Buffer.concat(ordered.map(c => {
    const d = createDecipheriv('aes-256-gcm', dek, c.iv)
    d.setAAD(Buffer.from(blobAad(ctx, statementId, kind, page, c.chunkNo), 'utf8'))
    d.setAuthTag(c.tag)
    return Buffer.concat([d.update(c.ciphertext), d.final()])
  }))
}

export const setAad = (ctx: TenantContext, setId: string) => `statement_sets.result:${ctx.orgId}:${ctx.environment}:${setId}`
