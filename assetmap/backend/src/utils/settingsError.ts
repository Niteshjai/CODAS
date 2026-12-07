// Error of the settings and notification-preference flows. Lives in the shared kit because both
// identity (account settings) and accounts (alert preferences) raise and map it.
export class SettingsError extends Error {
  constructor(message: string, public statusCode: 400 | 402 | 404 | 409 | 429 = 400, public code = 'SETTINGS_ERROR') {
    super(message)
  }
}
