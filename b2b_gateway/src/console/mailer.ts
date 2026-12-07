import { b2bConfig } from '../config/b2bConfig.js'

// Outbound email for the console (team invitations and sign-in resets). Staff email is AssetMap's
// own operational messaging, not processing of institution customer data, so it does not go
// through the sandbox vendor ledger (beginVendorCall); it never contains customer data.
//
// Transports: smtp (nodemailer, any SMTP relay), log (development: the message is written to the
// log, which is how a developer gets an invite link) and none (production default until a relay
// is configured). Whoever issues an invitation always gets the link back too, so onboarding
// never depends on email delivery.
//
// White-label: an org's sender name changes only the display name. The address is always
// MAIL_FROM_ADDRESS (AssetMap's verified domain), so a sender name cannot impersonate a domain.

export interface MailMessage {
  to: string
  subject: string
  text: string
  /** Display name, already validated (branding.ts) */
  senderName?: string | null
}

export interface MailResult { sent: boolean; transport: string }

export interface Mailer {
  send(message: MailMessage): Promise<MailResult>
}

/** "Name via AssetMap" <address>. Quotes, backslashes and line breaks never reach the header. */
export function fromHeader(senderName: string | null | undefined, address: string): string {
  const name = (senderName ? `${senderName} via AssetMap` : 'AssetMap').replace(/["\\\r\n<>]/g, '')
  return `"${name}" <${address}>`
}

function logMailer(log: (msg: string) => void): Mailer {
  return {
    async send(m) {
      log(`[mail:log] to=${m.to} from=${fromHeader(m.senderName, b2bConfig().mail.fromAddress)} subject=${m.subject}\n${m.text}`)
      return { sent: false, transport: 'log' }
    },
  }
}

function smtpMailer(): Mailer {
  let transporter: { sendMail(o: object): Promise<unknown> } | null = null
  return {
    async send(m) {
      const cfg = b2bConfig().mail
      if (!cfg.smtp) return { sent: false, transport: 'smtp' }
      if (!transporter) {
        const nodemailer = (await import('nodemailer')).default
        transporter = nodemailer.createTransport({
          host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure,
          auth: cfg.smtp.user ? { user: cfg.smtp.user, pass: cfg.smtp.pass ?? '' } : undefined,
        })
      }
      await transporter.sendMail({ from: fromHeader(m.senderName, cfg.fromAddress), to: m.to, subject: m.subject, text: m.text })
      return { sent: true, transport: 'smtp' }
    },
  }
}

/** Test transport: keeps every message. */
export class MemoryMailer implements Mailer {
  readonly outbox: (MailMessage & { from: string })[] = []
  async send(m: MailMessage): Promise<MailResult> {
    this.outbox.push({ ...m, from: fromHeader(m.senderName, b2bConfig().mail.fromAddress) })
    return { sent: true, transport: 'memory' }
  }
}

let override: Mailer | null = null
let configured: Mailer | null = null

export function mailer(): Mailer {
  if (override) return override
  if (!configured) {
    const t = b2bConfig().mail.transport
    configured = t === 'smtp' ? smtpMailer()
      : t === 'log' ? logMailer(msg => process.stdout.write(`${msg}\n`))
      : { async send() { return { sent: false, transport: 'none' } } }
  }
  return configured
}

export function setMailerForTests(m: Mailer | null): void {
  override = m
}
