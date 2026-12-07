import { b2bConfig } from '../config/b2bConfig.js'
import { localKeyProvider, setKeyProvider, type KeyProvider } from './fieldCrypto.js'

// Where the field-encryption data keys come from.
//
//   local     (default) B2B_DATA_KEYS holds the 32-byte keys in hex. For development, CI and small
//             deployments where the secrets manager is the protection.
//   envelope  B2B_DATA_KEYS_WRAPPED holds each data key encrypted ("wrapped") by a key-encryption
//             key that never leaves a KMS / HSM. At startup each data key is unwrapped once
//             through a KeyUnwrapper and kept in memory; ciphertexts carry the data-key id, so
//             rotation works the same way (reencrypt.ts).
//
// No KMS vendor API is wired in yet: TODO(verify with vendor docs) for the chosen service (for an
// Azure deployment, Azure Key Vault's key unwrap operation) and its authentication (managed
// identity). Implement KeyUnwrapper for it and select it in createUnwrapper().

export interface KeyUnwrapper {
  readonly name: string
  unwrap(keyId: string, wrapped: Buffer): Promise<Buffer>
}

export function envelopeKeyProvider(keys: Map<string, Buffer>, activeKeyId: string): KeyProvider {
  if (!keys.has(activeKeyId)) throw new Error(`Active data key "${activeKeyId}" is not in the unwrapped keyring`)
  for (const [kid, k] of keys) if (k.length !== 32) throw new Error(`Data key "${kid}" is not 32 bytes after unwrapping`)
  return {
    activeKeyId: () => activeKeyId,
    getKey: (kid) => {
      const k = keys.get(kid)
      if (!k) throw new Error(`Unknown data key "${kid}"`)
      return k
    },
  }
}

/** Parse "k2:<base64>,k3:<base64>". */
export function parseWrappedKeyring(raw: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  for (const entry of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    const [kid, b64] = entry.split(':')
    if (!kid || !/^[a-z0-9]{1,16}$/.test(kid) || !b64) throw new Error('B2B_DATA_KEYS_WRAPPED must look like "k2:<base64>,k3:<base64>"')
    out.set(kid, Buffer.from(b64, 'base64'))
  }
  return out
}

export function createUnwrapper(name: string): KeyUnwrapper {
  // TODO(verify with vendor docs): implement the KMS unwrap call for the chosen provider
  throw new Error(`No KMS unwrapper "${name}" is implemented yet; use B2B_KEY_PROVIDER=local until one is`)
}

let active: KeyProvider = localKeyProvider
export const activeKeyProvider = (): KeyProvider => active

/** Call once at startup (server, CLIs) before any encryption. */
export async function initKeyProvider(unwrapper?: KeyUnwrapper): Promise<KeyProvider> {
  const cfg = b2bConfig()
  if (cfg.keyProvider === 'local') {
    active = localKeyProvider
  } else {
    const u = unwrapper ?? createUnwrapper(cfg.kmsUnwrapper ?? '')
    const wrapped = parseWrappedKeyring(cfg.wrappedDataKeys ?? '')
    const keys = new Map<string, Buffer>()
    for (const [kid, w] of wrapped) keys.set(kid, await u.unwrap(kid, w))
    active = envelopeKeyProvider(keys, cfg.activeKeyId)
  }
  setKeyProvider(active)
  return active
}
