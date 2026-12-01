import nodemailer from 'nodemailer';
import { logger } from './logger';
import { isLocalEnv, isMailEnabled } from './serverConfig';
import { isValidEmail } from './validation';

type Transport = ReturnType<typeof nodemailer.createTransport>;

function createTransport(): Transport {
  if (!process.env.SMTP_HOST) {
    // Only a local env may fall back to jsonTransport; anywhere else (including
    // unset NODE_ENV) nothing would be sent and the printout below would log reset links.
    if (!isLocalEnv()) {
      throw new Error('SMTP_HOST must be set (or NODE_ENV=development for console mail on a local machine)');
    }
    // Local fallback — log emails to the console
    return nodemailer.createTransport({ jsonTransport: true });
  }
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT ?? '465', 10),
    secure: parseInt(process.env.SMTP_PORT ?? '465', 10) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    // nodemailer's defaults are minutes; a stuck SMTP server shouldn't hold a request that long.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
}

// Built on the first send, so a server with mail off never needs SMTP settings.
let transport: Transport | null = null;

interface MailOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
}

// The part after the last @, so logs never hold a full address.
function recipientDomain(to: string): string {
  const at = to.lastIndexOf('@');
  return at >= 0 && at < to.length - 1 ? to.slice(at + 1).toLowerCase() : 'unknown';
}

export { isMailEnabled };

export async function sendMail(opts: MailOptions): Promise<void> {
  if (!isMailEnabled()) {
    // No address, domain, subject or body: nothing about the message.
    logger.info('mail off: message skipped');
    return;
  }

  // Also covers addresses stored before the stricter check.
  if (!isValidEmail(opts.to)) {
    logger.warn('Email refused: invalid recipient', { recipientDomain: recipientDomain(opts.to) });
    return;
  }

  transport ??= createTransport();
  const info = await transport.sendMail({
    // The fallback is for vernal.garden and local development; loadServerConfig requires SMTP_FROM elsewhere.
    from: process.env.SMTP_FROM ?? 'Vernal <noreply@vernal.garden>',
    ...opts,
  });

  // In development (jsonTransport), log the message so you can read the reset link
  if (!process.env.SMTP_HOST) {
    console.log('[mailer] Email (dev mode — not sent):');
    console.log(`  To: ${opts.to}`);
    console.log(`  Subject: ${opts.subject}`);
    console.log(`  Text: ${opts.text}`);
  } else {
    logger.info('Email sent', { recipientDomain: recipientDomain(opts.to), messageId: info.messageId });
  }
}
