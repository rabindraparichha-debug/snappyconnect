import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TenantOrmModule } from '../common/tenant-orm.module';
import { ActivityModule } from '../activity/activity.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { DncModule } from '../dnc/dnc.module';
import { UsersModule } from '../users/users.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ProvidersModule } from '../providers/providers.module';
import { SettingsModule } from '../settings/settings.module';
import { Tenant } from '../tenants/tenant.entity';
import { SmsModule } from '../sms/sms.module';
import { SmsLog } from '../sms/sms-log.entity';
import { CallLog } from './call-log.entity';
import { CallRequest } from './call-request.entity';
import { User } from '../users/user.entity';
import { CallsController } from './calls.controller';
import { CallsService } from './calls.service';
import { CallLimitsService } from './call-limits.service';
import { TrialAllowanceService } from './trial-allowance.service';
import { RecordingsService } from './recordings.service';
import { SupportLineService } from './support-line.service';
import { VoicemailsModule } from '../voicemails/voicemails.module';
import { AsteriskSupportController } from './asterisk-support.controller';
import { VoiceWebhookController } from './voice-webhook.controller';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [
    VoicemailsModule,
    TypeOrmModule.forFeature([CallLog, CallRequest, User, Tenant, SmsLog]),
    TenantOrmModule.forFeature([CallLog, CallRequest, User]),
    ProvidersModule,
    SettingsModule,
    forwardRef(() => SmsModule),
    NotificationsModule,
    ActivityModule,
    WebhooksModule,
    DncModule,
    UsersModule,
  ],
  controllers: [CallsController, WebhooksController, VoiceWebhookController, AsteriskSupportController],
  providers: [CallLimitsService, TrialAllowanceService, CallsService, RecordingsService, SupportLineService],
  exports: [
    CallsService,
    RecordingsService,
    CallLimitsService,
    TrialAllowanceService,
    SupportLineService,
  ],
})
export class CallsModule {}
