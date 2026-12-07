// Services allowed to read partner-facing user data over the internal API: the B2B gateway serves
// consented data to institutions (its legacy /b2b/v1 transforms) and sweeps its own consent rows
// against identity. Sensitive routes check request.serviceCaller.from against this list.
export const PARTNER_DATA_CALLERS: readonly string[] = ['gateway']
