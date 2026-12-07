import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { documentVault, VaultError, MAX_DOCUMENT_BYTES } from '../../src/services/documentVault';
import { setDocumentDriverForTests, createLocalDriverForTests } from '../../src/services/documentStore';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

async function expectVaultError(fn: () => Promise<unknown>, status: number) {
  let caught: unknown;
  try { await fn(); } catch (err) { caught = err; }
  expect(caught instanceof VaultError).toBe(true);
  expect((caught as VaultError).status).toBe(status);
}

const pdfBytes = (marker: string) => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from(marker), Buffer.from('\n%%EOF')]);

export function registerDocumentVaultTests() {
  describe('documentVault (encrypted document storage)', () => {
    const ids: string[] = [];
    let tmpRoot: string;

    beforeAll(async () => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-test-'));
      setDocumentDriverForTests(createLocalDriverForTests(tmpRoot));
      for (let i = 0; i < 2; i++) {
        const res = await pool.query(
          `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1, $2, $3) RETURNING id`,
          [crypto.randomBytes(16).toString('hex'), encryptPII(`Vault User ${i}`), encryptPII(`+919${crypto.randomInt(100000000, 999999999)}`)]
        );
        ids.push(res.rows[0].id);
      }
    });

    afterAll(async () => {
      setDocumentDriverForTests(null);
      await pool.query('DELETE FROM user_documents WHERE user_id = ANY($1)', [ids]);
      for (const id of ids) await pool.query('DELETE FROM users WHERE id = $1', [id]).catch(() => {});
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('round-trips upload, list, download and delete', async () => {
      const content = pdfBytes('death certificate of Test Person');
      const doc = await documentVault.upload({ userId: ids[0], category: 'estate', fileName: 'cert.pdf', buffer: content });
      expect(doc.mimeType).toBe('application/pdf');
      expect(doc.sizeBytes).toBe(content.length);
      expect(doc.fileName).toBe('cert.pdf');
      expect('storageKey' in doc).toBe(false);

      const list = await documentVault.list(ids[0]);
      expect(list.length).toBe(1);
      expect(list[0].fileName).toBe('cert.pdf');
      expect('storage_key' in list[0]).toBe(false);

      const dl = await documentVault.download(ids[0], doc.id);
      expect(dl.buffer.equals(content)).toBe(true);

      await documentVault.remove(ids[0], doc.id);
      expect((await documentVault.list(ids[0])).length).toBe(0);
      await expectVaultError(() => documentVault.download(ids[0], doc.id), 404);
      const left = await pool.query('SELECT storage_key, deleted_at FROM user_documents WHERE id = $1', [doc.id]);
      expect(left.rows[0].deleted_at).not.toBe(null);
      expect(fs.existsSync(path.join(tmpRoot, left.rows[0].storage_key))).toBe(false);
    });

    it('rejects an executable renamed to .pdf (magic bytes)', async () => {
      const exe = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(200)]);
      await expectVaultError(() => documentVault.upload({ userId: ids[0], category: 'other', fileName: 'invoice.pdf', buffer: exe }), 400);
    });

    it('rejects files over 10 MB', async () => {
      const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(MAX_DOCUMENT_BYTES)]);
      await expectVaultError(() => documentVault.upload({ userId: ids[0], category: 'other', fileName: 'big.pdf', buffer: big }), 413);
    });

    it('isolates owners: another user gets 404 on download and delete', async () => {
      const doc = await documentVault.upload({ userId: ids[0], category: 'identity', fileName: 'id.pdf', buffer: pdfBytes('private id') });
      await expectVaultError(() => documentVault.download(ids[1], doc.id), 404);
      await expectVaultError(() => documentVault.remove(ids[1], doc.id), 404);
      expect((await documentVault.list(ids[1])).length).toBe(0);
      expect((await documentVault.download(ids[0], doc.id)).buffer.length).toBeGreaterThan(0);
    });

    it('stores ciphertext, not the plaintext, on disk', async () => {
      const marker = `PLAINTEXT-MARKER-${crypto.randomUUID()}`;
      const content = pdfBytes(marker);
      const doc = await documentVault.upload({ userId: ids[0], category: 'will', fileName: 'will.pdf', buffer: content });
      const row = await pool.query('SELECT storage_key, file_name_enc, sha256 FROM user_documents WHERE id = $1', [doc.id]);
      const onDisk = fs.readFileSync(path.join(tmpRoot, row.rows[0].storage_key));
      expect(onDisk.includes(Buffer.from(marker))).toBe(false);
      expect(onDisk.includes(Buffer.from('%PDF-'))).toBe(false);
      expect(row.rows[0].file_name_enc).not.toContain('will.pdf');
      expect(row.rows[0].sha256).toBe(crypto.createHash('sha256').update(content).digest('hex'));
    });
  });
}
