// R48 — account activation: the ONE derivation + the ONE owner-vouch
// flag set. Pure functions — no Nest, no DB — so the unit spec can
// cover them without booting anything.
//
// Background (found live 2026-12-04): a NEW email-only customer
// registered but could never be activated — no activation email can be
// delivered while outbound mail is suspended (Mailjet ticket 4366017),
// the owner panel had NO activate control, and an owner password reset
// did NOT flip the activation flag for email accounts (it did for
// phone-only accounts, R41). Consequence: no new email customer could
// use the platform at all.
//
// The activation flag is INDEPENDENT of the account status: a pending
// account reads status 'active' (the default) while still refused at
// the login gate. Activation = at least one verified flag:
//   - email accounts: emailVerified (the flag login-email checks)
//   - phone-only accounts: phoneVerified (the flag phone login checks)
//   - an account with both contacts: both flags.

/** حالة التفعيل التي تعرضها كل قراءة للدليل: «بانتظار التفعيل» إن لم يكتمل أي مسار تحقق (لا إيميل موثّق ولا هاتف موثّق)، وإلا «مفعّل». */
export function userActivationStatus(u: {
  emailVerified?: boolean | null;
  phoneVerified?: boolean | null;
}): 'pending' | 'active' {
  return !u.emailVerified && !u.phoneVerified ? 'pending' : 'active';
}

/** ما يضبطه تفعيل المالك: علامة التحقق المطابقة لكل وسيلة اتصال يملكها الحساب فعلًا — يقلب علامة التفعيل فقط، لا يضبط كلمة مرور ولا يتجاوز أي شيء آخر. */
export function ownerActivationFlags(u: {
  email?: string | null;
  phone?: string | null;
}): { emailVerified: boolean; phoneVerified: boolean } {
  return { emailVerified: Boolean(u.email), phoneVerified: Boolean(u.phone) };
}
