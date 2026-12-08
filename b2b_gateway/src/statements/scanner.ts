import { Socket } from 'node:net'
import { b2bConfig } from '../config/b2bConfig.js'
import { ApiError } from '../http/errors.js'

// Virus scanning of uploaded files, behind an interface.
//
//   ClamdScanner       ClamAV daemon over TCP (INSTREAM). The real scanner for production
//   PassThroughScanner scans nothing. Allowed only outside production (sandbox, development, tests)
//   (tests)            a marker scanner proves a rejected file stores nothing
//
// Fail closed: in production an upload without a configured scanner, or with a scanner that cannot be
// reached, is refused with 503 VIRUS_SCANNER_UNAVAILABLE. Nothing is stored and nothing is scanned
// "later".

export interface ScanResult { clean: boolean }

export interface VirusScanner {
  readonly name: string
  scan(data: Buffer): Promise<ScanResult>
}

export class ScannerUnavailableError extends Error {
  constructor() { super('SCANNER_UNAVAILABLE'); this.name = 'ScannerUnavailableError' }
}

export const PassThroughScanner: VirusScanner = { name: 'pass-through (no scanning)', scan: async () => ({ clean: true }) }

/**
 * ClamAV clamd over TCP.
 * TODO(verify with vendor docs): the INSTREAM framing below is written from the clamd documentation as
 * remembered, not checked against a running daemon: the command "zINSTREAM\0", then chunks of
 * [4-byte big-endian length][data], ended by a zero-length chunk; the reply is "stream: OK",
 * "stream: <signature> FOUND" or "... ERROR", NUL-terminated. clamd's StreamMaxLength (default 25 MB)
 * must be at least STATEMENT_MAX_FILE_MB, or it answers "INSTREAM size limit exceeded. ERROR".
 */
export class ClamdScanner implements VirusScanner {
  readonly name = 'clamd'
  constructor(private readonly host: string, private readonly port: number, private readonly timeoutMs: number) {}

  scan(data: Buffer): Promise<ScanResult> {
    return new Promise((resolve, reject) => {
      const socket = new Socket()
      let reply = ''
      let settled = false
      const finish = (fn: () => void) => { if (settled) return; settled = true; socket.destroy(); fn() }
      socket.setTimeout(this.timeoutMs, () => finish(() => reject(new ScannerUnavailableError())))
      socket.on('error', () => finish(() => reject(new ScannerUnavailableError())))
      socket.on('data', d => { reply += d.toString('latin1') })
      socket.on('end', () => finish(() => {
        const text = reply.replace(/\0/g, '').trim()
        if (/\bOK$/.test(text)) return resolve({ clean: true })
        if (text.endsWith('FOUND')) return resolve({ clean: false })
        reject(new ScannerUnavailableError())            // ERROR or anything unexpected: fail closed
      }))
      socket.connect(this.port, this.host, () => {
        socket.write('zINSTREAM\0')
        const CHUNK = 64 * 1024
        for (let i = 0; i < data.length; i += CHUNK) {
          const part = data.subarray(i, i + CHUNK)
          const len = Buffer.alloc(4)
          len.writeUInt32BE(part.length)
          socket.write(len)
          socket.write(part)
        }
        socket.write(Buffer.alloc(4))
      })
    })
  }
}

let override: VirusScanner | null = null
/** Tests: replace the scanner (null restores the configured one). */
export function setScannerForTests(s: VirusScanner | null): void { override = s }

/** The scanner uploads go through, or throws the fail-closed error. */
export function activeScanner(): VirusScanner {
  if (override) return override
  const cfg = b2bConfig()
  if (cfg.statements.virusScanner === 'clamd') return new ClamdScanner(cfg.statements.clamd.host, cfg.statements.clamd.port, cfg.statements.clamd.timeoutMs)
  if (cfg.production) throw new ApiError(503, 'VIRUS_SCANNER_UNAVAILABLE', 'Statement uploads are unavailable: no virus scanner is configured. Nothing was stored.')
  return PassThroughScanner
}

/** Scan, mapping every scanner problem to the fail-closed 503 and a finding to a 422. */
export async function scanOrReject(data: Buffer): Promise<void> {
  const scanner = activeScanner()
  let result: ScanResult
  try {
    result = await scanner.scan(data)
  } catch {
    throw new ApiError(503, 'VIRUS_SCANNER_UNAVAILABLE', 'The virus scanner could not be reached, so the file was not accepted. Nothing was stored. Retry shortly.')
  }
  if (!result.clean) throw new ApiError(422, 'FILE_REJECTED_BY_SCANNER', 'The file was rejected by the virus scan. Nothing was stored.')
}
