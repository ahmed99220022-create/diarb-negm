/** Undeliverable/test email domains (RFC 2606 + .test/.invalid/
 *  .localhost): sending real mail to them only produces bounces
 *  (live 2026-12-12: activation code to *@example.com bounced).
 *  Production registration/mailer suppress them; non-production
 *  E2E file-outbox flows keep working. */
export function isUndeliverableEmailDomain(email: unknown): boolean {
  if (typeof email !== 'string') return false;
  const domain = email.trim().toLowerCase().split('@').pop() ?? '';
  return (
    domain === 'example.com' ||
    domain === 'example.net' ||
    domain === 'example.org' ||
    domain.endsWith('.example.com') ||
    domain.endsWith('.example.net') ||
    domain.endsWith('.example.org') ||
    domain.endsWith('.test') ||
    domain.endsWith('.invalid') ||
    domain.endsWith('.localhost') ||
    domain === 'localhost'
  );
}
