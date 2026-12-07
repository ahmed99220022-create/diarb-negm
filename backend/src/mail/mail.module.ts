import { Module } from '@nestjs/common';
import { MailerService } from './mailer.service';
import { MailAdminController } from './mail-admin.controller';

@Module({
  controllers: [MailAdminController],
  providers: [MailerService],
  exports: [MailerService],
})
export class MailModule {}
