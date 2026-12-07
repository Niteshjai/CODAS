-- Rollback for 061_two_factor_columns.sql: intentionally a no-op.
--
-- 061 only adds columns that the application code requires (src/auth/twoFactorAuth.ts) and that
-- most existing databases already had before 061 ran. Dropping them would delete users' 2FA
-- history (enabled/used/disabled timestamps) and break two-factor login, and there is no way to
-- tell which databases got them from 061. Nothing to undo.
SELECT 1;
