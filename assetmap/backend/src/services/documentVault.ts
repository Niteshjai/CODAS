import crypto from 'crypto';
import path from 'path';
import { pool } from '../db/connection';
import { encryptPII, decryptPII } from '../utils/encryption';
import { auditLogger } from './auditLogger';
import { documentStore } from './documentStore';

// ═══════════════════════════════════════════════════════════════
// Document vault — user files with encrypted names and bytes, owner-scoped access, audited.
// ═══════════════════════════════════════════════════════════════

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_CATEGORIES = ['will', 'estate', 'recovery', 'identity', 'property', 'insurance', 'other'] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export class VaultError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

export interface DocumentMeta {
  id: string;
  category: DocumentCategory;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  linkedEntityType: string | null;
  linkedEntityId: string | null;
  createdAt: string;
}

export interface RequestContext { ip?: string; userAgent?: string }

/** Detect the real type from leading bytes; never trust the extension or the client mime. */
export function sniffMime(buf: Buffer): 'application/pdf' | 'image/jpeg' | 'image/png' | null {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

const EXT_FOR: Record<string, string> = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };

function cleanName(raw: string, mime: string): string {
  // Strip path parts and control characters; the name is display-only
  let name = path.basename((raw || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  if (!name) name = 'document';
  if (!path.extname(name)) name += EXT_FOR[mime];
  return name;
}

function toMeta(row: any): DocumentMeta {
  let fileName = 'document';
  try { fileName = decryptPII(row.file_name_enc); } catch { /* unreadable name: keep placeholder */ }
  return {
    id: row.id,
    category: row.category,
    fileName,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    linkedEntityType: row.linked_entity_type,
    linkedEntityId: row.linked_entity_id,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

const COLS = 'id, category, file_name_enc, mime_type, size_bytes, linked_entity_type, linked_entity_id, created_at';

export const documentVault = {
  async upload(params: {
    userId: string;
    category: DocumentCategory;
    fileName: string;
    buffer: Buffer;
    linkedEntityType?: string | null;
    linkedEntityId?: string | null;
  } & RequestContext): Promise<DocumentMeta> {
    const { userId, category, buffer } = params;
    if (!DOCUMENT_CATEGORIES.includes(category)) throw new VaultError(400, 'Unknown document category');
    if (buffer.length === 0) throw new VaultError(400, 'The file is empty');
    if (buffer.length > MAX_DOCUMENT_BYTES) throw new VaultError(413, 'Files must be 10 MB or smaller');
    const mime = sniffMime(buffer);
    if (!mime) throw new VaultError(400, 'Only PDF, JPG and PNG documents are accepted');

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const storageKey = `${userId}/${crypto.randomUUID()}`;
    await documentStore.put(storageKey, buffer);

    let row;
    try {
      const res = await pool.query(
        `INSERT INTO user_documents
           (user_id, category, linked_entity_type, linked_entity_id, file_name_enc, mime_type, size_bytes, sha256, storage_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING ${COLS}`,
        [userId, category, params.linkedEntityType ?? null, params.linkedEntityId ?? null,
         encryptPII(cleanName(params.fileName, mime)), mime, buffer.length, sha256, storageKey]
      );
      row = res.rows[0];
    } catch (err) {
      await documentStore.delete(storageKey).catch(() => {});
      throw err;
    }

    await auditLogger.log(userId, 'UPLOAD_DOCUMENT', 'user_documents', row.id, params.ip, params.userAgent,
      { category, sizeBytes: buffer.length });
    return toMeta(row);
  },

  async list(userId: string, category?: DocumentCategory): Promise<DocumentMeta[]> {
    const res = await pool.query(
      `SELECT ${COLS} FROM user_documents
        WHERE user_id = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR category = $2)
        ORDER BY created_at DESC`,
      [userId, category ?? null]
    );
    return res.rows.map(toMeta);
  },

  async download(userId: string, id: string, ctx: RequestContext = {}): Promise<{ meta: DocumentMeta; buffer: Buffer }> {
    const res = await pool.query(
      `SELECT ${COLS}, storage_key FROM user_documents WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [id, userId]
    );
    if (!res.rows[0]) throw new VaultError(404, 'Document not found');
    let buffer: Buffer;
    try {
      buffer = await documentStore.get(res.rows[0].storage_key);
    } catch (err: any) {
      if (err?.name === 'StorageNotConfiguredError') throw err;
      throw new VaultError(404, 'Document is no longer available');
    }
    await auditLogger.log(userId, 'DOCUMENT_DOWNLOADED', 'user_documents', id, ctx.ip, ctx.userAgent,
      { category: res.rows[0].category });
    return { meta: toMeta(res.rows[0]), buffer };
  },

  async remove(userId: string, id: string, ctx: RequestContext = {}): Promise<void> {
    const res = await pool.query(
      `SELECT storage_key, category FROM user_documents WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [id, userId]
    );
    if (!res.rows[0]) throw new VaultError(404, 'Document not found');
    await documentStore.delete(res.rows[0].storage_key);
    await pool.query(`UPDATE user_documents SET deleted_at = NOW() WHERE id = $1 AND user_id = $2`, [id, userId]);
    await auditLogger.log(userId, 'DOCUMENT_DELETED', 'user_documents', id, ctx.ip, ctx.userAgent,
      { category: res.rows[0].category });
  },

  /** Attach already-uploaded documents to the entity (e.g. an estate case) created after them. */
  async link(userId: string, documentIds: string[], entityType: string, entityId: string): Promise<void> {
    if (documentIds.length === 0) return;
    await pool.query(
      `UPDATE user_documents SET linked_entity_type = $3, linked_entity_id = $4
        WHERE user_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [userId, documentIds, entityType, entityId]
    );
  },
};
