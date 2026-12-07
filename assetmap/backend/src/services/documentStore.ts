import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// ═══════════════════════════════════════════════════════════════
// Document store — encrypted blob storage behind a small driver interface.
// Every file is AES-256-GCM encrypted here (per-file random IV, key derived from ENCRYPTION_KEY
// via HKDF, storage key bound as AAD) BEFORE it reaches a driver, so access to the bucket or
// disk alone never exposes a death certificate or an ID.
// Driver choice: Azure Blob > Google Cloud Storage > S3 > local disk (non-production only; production with nothing
// configured fails with StorageNotConfiguredError so the route can answer 503).
// ═══════════════════════════════════════════════════════════════

export interface BlobDriver {
  readonly name: 'azure' | 'gcs' | 's3' | 'local';
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export class StorageNotConfiguredError extends Error {
  constructor() {
    super('Document storage is not configured');
    this.name = 'StorageNotConfiguredError';
  }
}

const MAGIC = Buffer.from('AMV1');
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,200}$/;

function assertKey(key: string): void {
  if (!KEY_RE.test(key) || key.includes('//')) throw new Error('Invalid storage key');
}

let derivedKey: Buffer | null = null;
function vaultKey(): Buffer {
  if (derivedKey) return derivedKey;
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) throw new Error('ENCRYPTION_KEY must be 64 hex characters');
  derivedKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), 'document-vault', 32));
  return derivedKey;
}

/** Layout: "AMV1" | iv(12) | authTag(16) | ciphertext */
export function encryptBytes(plain: Buffer, key: string): Buffer {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey(), iv, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(key));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ct]);
}

export function decryptBytes(blob: Buffer, key: string): Buffer {
  if (blob.length < MAGIC.length + IV_LEN + TAG_LEN || !blob.subarray(0, 4).equals(MAGIC)) {
    throw new Error('Stored document is corrupt');
  }
  const iv = blob.subarray(4, 4 + IV_LEN);
  const tag = blob.subarray(4 + IV_LEN, 4 + IV_LEN + TAG_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', vaultKey(), iv, { authTagLength: TAG_LEN });
  decipher.setAAD(Buffer.from(key));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(4 + IV_LEN + TAG_LEN)), decipher.final()]);
}

// ── Drivers ──────────────────────────────────────────────────

export const LOCAL_UPLOAD_ROOT = path.resolve(__dirname, '..', '..', '.uploads');

function localDriver(root: string): BlobDriver {
  const resolve = (key: string) => {
    assertKey(key);
    const p = path.resolve(root, key);
    if (!p.startsWith(root + path.sep)) throw new Error('Invalid storage key');
    return p;
  };
  return {
    name: 'local',
    async put(key, data) {
      const p = resolve(key);
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      await fs.promises.writeFile(p, data, { mode: 0o600 });
    },
    get: (key) => fs.promises.readFile(resolve(key)),
    async delete(key) {
      await fs.promises.rm(resolve(key), { force: true });
    },
  };
}

function azureDriver(connectionString: string, container: string): BlobDriver {
  let client: Promise<import('@azure/storage-blob').ContainerClient> | null = null;
  const getContainer = () => (client ??= (async () => {
    const { BlobServiceClient } = await import('@azure/storage-blob');
    const c = BlobServiceClient.fromConnectionString(connectionString).getContainerClient(container);
    await c.createIfNotExists();
    return c;
  })());
  return {
    name: 'azure',
    async put(key, data) {
      assertKey(key);
      await (await getContainer()).getBlockBlobClient(key).uploadData(data);
    },
    async get(key) {
      assertKey(key);
      return (await getContainer()).getBlockBlobClient(key).downloadToBuffer();
    },
    async delete(key) {
      assertKey(key);
      await (await getContainer()).getBlockBlobClient(key).deleteIfExists();
    },
  };
}

// Google Cloud Storage. Authenticates with Application Default Credentials (on Cloud Run, the
// service's own service account, which needs roles/storage.objectUser on the bucket). No keys.
function gcsDriver(bucketName: string): BlobDriver {
  let client: Promise<import('@google-cloud/storage').Bucket> | null = null;
  const getBucket = () => (client ??= (async () => {
    const { Storage } = await import('@google-cloud/storage');
    return new Storage().bucket(bucketName);
  })());
  return {
    name: 'gcs',
    async put(key, data) {
      assertKey(key);
      await (await getBucket()).file(key).save(data, { resumable: false, contentType: 'application/octet-stream' });
    },
    async get(key) {
      assertKey(key);
      const [buf] = await (await getBucket()).file(key).download();
      return buf;
    },
    async delete(key) {
      assertKey(key);
      await (await getBucket()).file(key).delete({ ignoreNotFound: true });
    },
  };
}

function s3Driver(region: string, bucket: string): BlobDriver {
  type Sdk = typeof import('@aws-sdk/client-s3');
  let client: Promise<{ s3: InstanceType<Sdk['S3Client']>; sdk: Sdk }> | null = null;
  const getClient = () => (client ??= (async () => {
    const sdk = await import('@aws-sdk/client-s3');
    return { s3: new sdk.S3Client({ region }), sdk };
  })());
  return {
    name: 's3',
    async put(key, data) {
      assertKey(key);
      const { s3, sdk } = await getClient();
      await s3.send(new sdk.PutObjectCommand({
        Bucket: bucket, Key: key, Body: data, ContentType: 'application/octet-stream', ServerSideEncryption: 'AES256',
      }));
    },
    async get(key) {
      assertKey(key);
      const { s3, sdk } = await getClient();
      const out = await s3.send(new sdk.GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await out.Body!.transformToByteArray());
    },
    async delete(key) {
      assertKey(key);
      const { s3, sdk } = await getClient();
      await s3.send(new sdk.DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

let override: BlobDriver | null = null;
let cached: BlobDriver | null = null;

/** Tests can pin a driver (e.g. local under a temp dir). Pass null to restore env selection. */
export function setDocumentDriverForTests(d: BlobDriver | null): void {
  override = d;
}
export function createLocalDriverForTests(root: string): BlobDriver {
  return localDriver(path.resolve(root));
}

export function getDriver(): BlobDriver {
  if (override) return override;
  if (cached) return cached;
  const env = process.env;
  if (env.AZURE_STORAGE_CONNECTION_STRING && env.AZURE_STORAGE_CONTAINER) {
    cached = azureDriver(env.AZURE_STORAGE_CONNECTION_STRING, env.AZURE_STORAGE_CONTAINER);
  } else if (env.GCS_BUCKET_DOCUMENTS) {
    cached = gcsDriver(env.GCS_BUCKET_DOCUMENTS);
  } else if (env.AWS_REGION && env.S3_BUCKET_DOCUMENTS && (env.NODE_ENV === 'production' || env.AWS_ACCESS_KEY_ID)) {
    // Outside production the example .env ships a region and bucket with no keys: fall to disk then
    cached = s3Driver(env.AWS_REGION, env.S3_BUCKET_DOCUMENTS);
  } else if (env.NODE_ENV !== 'production') {
    cached = localDriver(LOCAL_UPLOAD_ROOT);
  } else {
    throw new StorageNotConfiguredError();
  }
  return cached;
}

export const documentStore = {
  async put(key: string, plain: Buffer): Promise<void> {
    const driver = getDriver();
    await driver.put(key, encryptBytes(plain, key));
  },
  async get(key: string): Promise<Buffer> {
    return decryptBytes(await getDriver().get(key), key);
  },
  async delete(key: string): Promise<void> {
    await getDriver().delete(key);
  },
};
