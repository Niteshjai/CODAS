import Busboy from 'busboy'
import { ApiError } from '../http/errors.js'

// Reads the multipart/form-data body of a statement upload from the buffered request.
//
// Why busboy and not @fastify/multipart: the /v1 pipeline needs the exact request bytes in
// request.rawBody (request signing and idempotency both hash them), so the body is buffered first
// (with a route-level size cap) and parsed from the buffer afterwards. @fastify/multipart consumes
// the request stream itself, which would either defeat the buffering or need the body twice.
// busboy is the small, dependency-free parser underneath it, and parses a buffer without streaming.
//
// Fields: `file` (exactly one), `password` and `application_date` (optional text). Other fields are ignored. The
// uploaded file name and content type are kept for the type check only and never stored or logged.

export interface UploadParts {
  file: Buffer | null
  filename: string | null
  mimetype: string | null
  password: string | null
  /** YYYY-MM-DD, optional: the date the customer applied (the reference of the cash-surge and future-date signals) */
  applicationDate: string | null
}

const bad = (message: string, status = 400) => new ApiError(status, 'INVALID_MULTIPART', message)

export function parseUpload(body: Buffer, contentType: string, limits: { maxFileBytes: number }): Promise<UploadParts> {
  return new Promise((resolve, reject) => {
    let bb: Busboy.Busboy
    try {
      bb = Busboy({ headers: { 'content-type': contentType }, limits: { files: 1, fields: 8, parts: 12, fileSize: limits.maxFileBytes, fieldSize: 2048, fieldNameSize: 64 } })
    } catch {
      return reject(bad('The request is not valid multipart/form-data'))
    }
    const out: UploadParts = { file: null, filename: null, mimetype: null, password: null, applicationDate: null }
    let tooLarge = false
    let failed = false
    const fail = (e: ApiError) => { if (!failed) { failed = true; reject(e) } }

    bb.on('file', (name, stream, info) => {
      if (name !== 'file') { stream.resume(); return fail(bad('The file must be sent in the form field "file"')) }
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('limit', () => { tooLarge = true })
      stream.on('end', () => { out.file = Buffer.concat(chunks); out.filename = info.filename || null; out.mimetype = info.mimeType || null })
    })
    bb.on('field', (name, value, info) => {
      if (name === 'application_date') {
        const v = value.trim()
        if (!v) return
        const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : null
        if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v || v < '2000-01-01' || d.getTime() > Date.now() + 86_400_000) {
          return fail(new ApiError(400, 'VALIDATION_ERROR', 'application_date must be a real date, YYYY-MM-DD, from 2000-01-01 and not in the future', { fields: [{ field: 'application_date', rule: 'format' }] }))
        }
        out.applicationDate = v
        return
      }
      if (name !== 'password') return
      if (info.valueTruncated || value.length > 256) return fail(bad('password is too long'))
      out.password = value.length ? value : null
    })
    bb.on('filesLimit', () => fail(bad('Send exactly one file')))
    bb.on('partsLimit', () => fail(bad('Too many form fields')))
    bb.on('error', () => fail(bad('The multipart body could not be read')))
    bb.on('close', () => {
      if (failed) return
      if (tooLarge) return reject(new ApiError(413, 'FILE_TOO_LARGE', `The file is larger than the ${Math.floor(limits.maxFileBytes / 1024 / 1024)} MB limit`))
      if (!out.file || !out.file.length) return reject(bad('The form field "file" is required and must not be empty'))
      resolve(out)
    })
    bb.end(body)
  })
}
