import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CallDirection } from '../common/enums';
import { TenantContext } from '../common/tenant-context';
import { SettingsService } from '../settings/settings.service';
import { CallLog } from './call-log.entity';
import { SmsLog } from '../sms/sms-log.entity';

/** What a customer gets before they connect their own provider account. */
export const TRIAL_DEFAULTS = { calls: 50, messages: 50 };

export interface TrialUsage {
  onTrial: boolean;
  calls: { used: number; limit: number };
  messages: { used: number; limit: number };
}

/**
 * The free trial: a fixed allowance of calls and messages, spent on the
 * platform's own Telnyx account.
 *
 * It is a whole-trial total rather than a daily rate, because the point is to
 * let someone evaluate the product, not to run their desk on our bill. The
 * allowance disappears the moment they connect their own account — from then
 * on Telnyx bills them and we have no reason to meter.
 */
@Injectable()
export class TrialAllowanceService {
  constructor(
    @InjectRepository(CallLog)
    private readonly callsRepo: Repository<CallLog>,
    @InjectRepository(SmsLog)
    private readonly smsRepo: Repository<SmsLog>,
    private readonly settings: SettingsService,
    private readonly tenantContext: TenantContext,
  ) {}

  /** The platform's own tenant is not a customer and is never metered. */
  private async isCustomerOnTrial(tenantId: string): Promise<boolean> {
    if (await this.settings.isPlatformTenant(tenantId)) return false;
    return (await this.settings.billingMode(tenantId)) === 'platform';
  }

  private async configured(): Promise<{ calls: number; messages: number }> {
    const limits = await this.settings.getPlatformProviderSettings('limits');
    const read = (value: unknown, fallback: number) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
    };
    return {
      calls: read(limits?.trialCalls, TRIAL_DEFAULTS.calls),
      messages: read(limits?.trialMessages, TRIAL_DEFAULTS.messages),
    };
  }

  async usage(tenantId: string): Promise<TrialUsage> {
    const onTrial = await this.isCustomerOnTrial(tenantId);
    const limits = await this.configured();
    const [calls, messages] = await this.tenantContext.runUnscoped(async () => [
      await this.callsRepo.count({ where: { tenantId, direction: CallDirection.OUTBOUND } }),
      await this.smsRepo.count({ where: { tenantId, direction: 'outbound' as any } }),
    ]);
    return {
      onTrial,
      calls: { used: calls, limit: limits.calls },
      messages: { used: messages, limit: limits.messages },
    };
  }

  /** Refuses once the trial allowance is spent. */
  async assertAllowed(tenantId: string, what: 'call' | 'message'): Promise<void> {
    if (!(await this.isCustomerOnTrial(tenantId))) return;
    const usage = await this.usage(tenantId);
    const bucket = what === 'call' ? usage.calls : usage.messages;
    if (bucket.limit > 0 && bucket.used >= bucket.limit) {
      throw new ForbiddenException(
        `Trial limit reached: ${bucket.used} of ${bucket.limit} ${what === 'call' ? 'calls' : 'messages'} used. ` +
          'Connect your own Telnyx account under Company → Calling account to continue.',
      );
    }
  }
}
