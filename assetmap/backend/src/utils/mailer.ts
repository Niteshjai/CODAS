// Outbound email delivery (Resend, then SMTP, then a dev fallback). Shared infrastructure with no
// domain data: identity (2FA codes and security notices), accounts (alerts) and the settings flow
// all send mail through it. alertService.sendEmail delegates here.
import { logger } from './logger'

export async function sendEmail(options: { to: string; subject: string; html: string }): Promise<boolean> {
  try {
    // 1. If Resend API key is available
    if (process.env.RESEND_API_KEY) {
      const { Resend } = await import('resend');
      const resend = new Resend(process.env.RESEND_API_KEY);
      const fromEmail = process.env.FROM_EMAIL || 'onboarding@resend.dev';
      const result = await resend.emails.send({
        from: fromEmail,
        to: options.to,
        subject: options.subject,
        html: options.html,
      });
      if (result.error) {
        logger.error('[AlertService] Resend API error', { error: result.error.message });
        return false;
      }
      logger.info(`[AlertService] Email sent via Resend. ID: ${result.data?.id}`);
      return true;
    }

    // 2. If SMTP / Nodemailer is configured
    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      const nodemailer = await import('nodemailer');
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port: Number(process.env.SMTP_PORT) || 465,
        secure: process.env.SMTP_SECURE !== 'false',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      });

      await transporter.sendMail({
        from: process.env.SMTP_FROM || `"Codas" <${process.env.SMTP_USER}>`,
        to: options.to,
        subject: options.subject,
        html: options.html,
      });
      logger.info('[AlertService] Email sent via SMTP');
      return true;
    }

    // 3. Fallback for development/testing when no email provider keys are set in .env
    // In production, report failure instead of pretending an email (e.g. a 2FA OTP) went out
    if (process.env.NODE_ENV === 'production') {
      logger.error('[AlertService] No email provider configured; email not sent');
      return false;
    }
    logger.warn(`[AlertService] No email provider configured; skipped "${options.subject}". Set RESEND_API_KEY or SMTP_USER/SMTP_PASS.`);
    return true;
  } catch (err) {
    logger.error('[AlertService] Email delivery failed', { error: (err as Error).message });
    return false;
  }
}
