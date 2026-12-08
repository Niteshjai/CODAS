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
  // Bank statements (ADR 0014). statements.dek_enc is each file's data key, wrapped by the field key, so rotation
  // re-wraps it. statement_blobs.ciphertext is AES-GCM under that data key (not a field token): rotation leaves it alone.
  { table: 'statements', column: 'dek_enc', key: ['id'], environmentScoped: true, aad: r => `statements.dek:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'statement_transactions', column: 'narration_enc', key: ['id'], environmentScoped: true, aad: r => `statement_transactions.narration:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'statement_transactions', column: 'reference_enc', key: ['id'], environmentScoped: true, aad: r => `statement_transactions.reference:${r.org_id}:${r.environment}:${r.id}` },
  // Phase 2 (migration 063): the merchant can be a person's name; the analysis result holds amounts per transaction id
  { table: 'statement_transactions', column: 'merchant_enc', key: ['id'], environmentScoped: true, aad: r => `statement_transactions.merchant:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'statement_analyses', column: 'result_enc', key: ['id'], environmentScoped: true, aad: r => `statement_analysis.result:${r.org_id}:${r.environment}:${r.id}` },
  // Phase 3 (migration 064): the integrity result holds ids, dates, amounts, positions and counts as evidence, never text from the document
  { table: 'statement_integrity', column: 'result_enc', key: ['id'], environmentScoped: true, aad: r => `statement_integrity.result:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'statement_sets', column: 'result_enc', key: ['id'], environmentScoped: true, aad: r => `statement_sets.result:${r.org_id}:${r.environment}:${r.id}` },
  // Reviewer notes (Phase 5): free text that may contain personal data, field-encrypted, never in audit metadata or logs
  { table: 'statement_signal_reviews', column: 'note_enc', key: ['id'], environmentScoped: true, aad: r => `statement_signal_reviews.note:${r.org_id}:${r.environment}:${r.id}` },
  { table: 'statement_overrides', column: 'note_enc', key: ['id'], environmentScoped: true, aad: r => `statement_overrides.note:${r.org_id}:${r.environment}:${r.id}` },
]
