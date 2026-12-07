// Every field-encrypted column, with the AAD it is bound to. The re-encryption job and the
// encryption_keys health check work from this list: a new encrypted column MUST be added here (a
// test checks that every *_enc column in schema b2b is listed).

export interface EncryptedColumn {
  table: string
  column: string
  /** Columns identifying a row (used in the UPDATE). */
  key: string[]
  /** Whether rows carry an environment (else org-level). */
  environmentScoped: boolean
  aad(row: Record<string, any>): string
}

export const ENCRYPTED_COLUMNS: EncryptedColumn[] = [
  { table: 'org_members', column: 'email_enc', key: ['id'], environmentScoped: false, aad: r => `org_members.email:${r.org_id}` },
  { table: 'org_members', column: 'totp_secret_enc', key: ['id'], environmentScoped: false, aad: r => `org_members.totp:${r.org_id}:${r.id}` },
  { table: 'member_invites', column: 'pending_totp_enc', key: ['id'], environmentScoped: false, aad: r => `member_invites.totp:${r.org_id}:${r.id}` },
  { table: 'api_keys', column: 'signing_secret_enc', key: ['id'], environmentScoped: true, aad: r => `api_keys.signing:${r.id}` },
  { table: 'idempotency_keys', column: 'response_body_enc', key: ['org_id', 'environment', 'idem_key'], environmentScoped: true, aad: r => `idempotency:${r.org_id}:${r.environment}:${r.idem_key}` },
  { table: 'assessments', column: 'result_enc', key: ['id'], environmentScoped: true, aad: r => `assessment.result:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'estate_reports', column: 'result_enc', key: ['id'], environmentScoped: true, aad: r => `estate_report.result:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'result_feedback', column: 'comment_enc', key: ['id'], environmentScoped: true, aad: r => `result_feedback.comment:${r.org_id}:${r.resource_id}` },
  { table: 'webhook_endpoints', column: 'secret_enc', key: ['id'], environmentScoped: true, aad: r => `webhook_endpoints.secret:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'webhook_endpoints', column: 'previous_secret_enc', key: ['id'], environmentScoped: true, aad: r => `webhook_endpoints.secret:${r.org_id}:${r.environment}:${r.id}` },
]
