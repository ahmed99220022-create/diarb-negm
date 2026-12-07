import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { MailerService } from './mailer.service';

/**
 * جولة إصلاح تدقيق الأدوار (F26) — حالة نقل البريد للمالك فقط
 * (GET /admin/mail-status): أي نقل مهيأ (Gmail API / SMTP / لا شيء)
 * وهل الاعتماد المخزّن صالح فعلًا — تشخيص بلا إرسال أي بريد، عبر
 * MailerService.checkTransport(). لا يُعاد أي سر أو توكن أبدًا.
 * (الفشل الحي: إرسال كود التفعيل يفشل حتميًا عبر كل العناوين —
 * النقل سليم برمجيًا، والسبب المرجح refresh token غير صالح في
 * Railway؛ هذا المسار يثبت ذلك من لوحة المالك بدل التخمين.)
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class MailAdminController {
  constructor(private readonly mailer: MailerService) {}

  @RequirePermissions('admin.config')
  @Get('mail-status')
  async mailStatus() {
    return this.mailer.checkTransport();
  }
}
