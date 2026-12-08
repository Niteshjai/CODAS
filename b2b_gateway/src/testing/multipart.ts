// Builds a multipart/form-data body for tests (the statement upload).
export function multipartBody(parts: { file?: { bytes: Buffer; filename: string; contentType: string }; fields?: Record<string, string> }, boundary = '----testboundary7f3a'): { body: Buffer; contentType: string } {
  const out: Buffer[] = []
  for (const [k, v] of Object.entries(parts.fields ?? {})) {
    out.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
  }
  if (parts.file) {
    out.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${parts.file.filename}"\r\nContent-Type: ${parts.file.contentType}\r\n\r\n`))
    out.push(parts.file.bytes, Buffer.from('\r\n'))
  }
  out.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(out), contentType: `multipart/form-data; boundary=${boundary}` }
}
