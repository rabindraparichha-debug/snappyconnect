import { Body, Controller, HttpCode, Logger, Post } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Public } from '../common/decorators/public.decorator';
import { DEFAULT_GREETING } from '../providers/numbers.controller';
import { TelnyxApiService } from '../providers/telnyx-api.service';
import { SettingsService } from '../settings/settings.service';
import { Tenant } from '../tenants/tenant.entity';
import { User } from '../users/user.entity';
import { VoicemailsService } from '../voicemails/voicemails.service';
import { SupportLineService } from './support-line.service';

/**
 * Call Control webhook for the shared board line: answers, reads a menu, and
 * transfers the caller to the chosen recruiter's direct line. Recruiters are
 * mapped to menu digits via providerConfig.ivrDigit (set in the Users page).
 *
 * Configure this URL on the Telnyx Voice API application:
 *   https://<host>/api/v1/webhooks/telnyx-voice
 */
/**
 * Where a recruiter's calls ring: their own Telnyx line, then their mobile.
 *
 * Forwarding to an arbitrary number is deliberately not offered — Telnyx bills
 * a forwarded leg as an outbound international call for the whole conversation.
 * Recruiters abroad sign in to SnappyConnect instead, which carries the call
 * over the internet at no per-minute cost.
 */
function destinationFor(user: User): string | undefined {
  return user.providerConfig?.telnyxNumber ?? user.mobileNumber ?? undefined;
}

/** How long to ring before giving up and offering voicemail. */
function ringSecondsFor(user: User): number {
  const secs = Number(user.providerConfig?.ringSeconds);
  return Number.isFinite(secs) && secs >= 5 && secs <= 60 ? secs : 25;
}

/** How long the AI operator has to pick up before a person is rung instead. */
const AI_ANSWER_SECONDS = 15;

function decodeState(clientState?: string): { vm?: string; leg?: string; ai?: string } | null {
  if (!clientState) return null;
  try {
    return JSON.parse(Buffer.from(clientState, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

@SkipThrottle()
@Controller('webhooks')
export class VoiceWebhookController {
  private readonly logger = new Logger(VoiceWebhookController.name);

  /** Legs that reached a recruiter, and legs already taking a message. */
  private readonly bridged = new Set<string>();
  /**
   * Callers' own legs. Only `call.initiated` says which way a call is going;
   * `call.answered` and `call.hangup` carry no direction, so the leg is
   * remembered here from the moment it arrives.
   */
  private readonly inboundLegs = new Map<string, number>();
  /** Leg → the recruiter whose mailbox is recording, so the finished
   * recording can be filed against the right person. */
  private readonly voicemailed = new Map<string, { userId: string; at: number }>();

  constructor(
    private readonly telnyx: TelnyxApiService,
    private readonly settings: SettingsService,
    // Deliberately the unscoped repositories. Telnyx calls this endpoint with
    // no credentials of ours, so there is no signed-in user to take a tenant
    // from: the lookup has to span every tenant to find the dialled number's
    // owner, and only then is the tenant known (see resolveTenantId).
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    @InjectRepository(Tenant)
    private readonly tenantsRepo: Repository<Tenant>,
    private readonly voicemails: VoicemailsService,
    private readonly support: SupportLineService,
  ) {}

  @Public()
  @Post('telnyx-voice')
  @HttpCode(200)
  async voice(@Body() event: any) {
    const type: string | undefined = event?.data?.event_type;
    const payload = event?.data?.payload;
    const callControlId: string | undefined = payload?.call_control_id;
    if (!type || !callControlId) return { received: true };

    // Legs whose recording never arrived would otherwise sit here forever.
    const staleBefore = Date.now() - 30 * 60 * 1000;
    for (const [leg, entry] of this.voicemailed) {
      if (entry.at < staleBefore) this.voicemailed.delete(leg);
    }

    // Only inbound legs run the menu; our own transfer legs must pass through.
    if (type === 'call.initiated' && payload?.direction === 'incoming') {
      this.inboundLegs.set(callControlId, Date.now());
    }
    for (const [leg, at] of this.inboundLegs) {
      if (at < staleBefore) this.inboundLegs.delete(leg);
    }
    const isInbound = payload?.direction === 'incoming' || this.inboundLegs.has(callControlId);

    try {
      switch (type) {
        case 'call.initiated':
          if (isInbound) await this.telnyx.answerCall(callControlId);
          break;

        case 'call.answered':
          if (isInbound) {
            // A support line with the AI operator switched on is answered by
            // the AI; everything else gets the menu as before — and the menu
            // only ever offers the tenant that owns the number dialled.
            const tenantId = await this.resolveTenantId(payload?.to);
            const handed = await this.sendToAiOperator(
              callControlId,
              payload?.from,
              payload?.to,
              tenantId,
            );
            if (!handed) await this.playMenu(callControlId, tenantId);
          }
          break;

        // A recruiter picked up — the transfer succeeded, so no voicemail.
        case 'call.bridged':
          this.bridged.add(callControlId);
          break;

        // An unanswered transfer ends here. The caller's own leg is still up,
        // so send them to that recruiter's voicemail instead of dropping them.
        case 'call.hangup': {
          const state = decodeState(payload?.client_state);

          // Our state can ride on either leg's events; the leg it names is
          // the caller's own.
          const callersLeg = !state?.leg || state.leg === callControlId;

          // The AI operator's leg ended. The caller's leg was parked rather
          // than hung up, so decide here: end the call, or ring a person.
          if (state?.ai && state.leg && !callersLeg) {
            const aiAnswered = this.bridged.has(callControlId);
            this.bridged.delete(callControlId);
            let next: Awaited<ReturnType<SupportLineService['aiLegEnded']>>;
            try {
              next = await this.support.aiLegEnded(state.ai, aiAnswered);
            } catch (err) {
              // The caller is parked and hearing nothing: when we cannot tell
              // what the AI decided, a person is the safe answer.
              this.logger.error(`AI leg end could not be read: ${(err as Error).message}`);
              next = { action: 'person' };
            }
            if (next.action === 'hangup') {
              await this.telnyx.hangup(state.leg);
            } else if (next.action === 'person') {
              await this.handToPerson(
                state.leg,
                next.person,
                next.line,
                next.tenantId ?? (await this.resolveTenantId(next.line)),
              );
            }
            break;
          }

          if (isInbound && callersLeg) {
            this.inboundLegs.delete(callControlId);
            await this.support.callerHungUp(callControlId);
          }

          if (state?.vm && state.leg && !this.bridged.has(callControlId)) {
            const user = await this.usersRepo.findOne({ where: { id: state.vm } });
            if (user && !this.voicemailed.has(state.leg)) {
              await this.toVoicemail(state.leg, user);
            }
          }
          this.bridged.delete(callControlId);
          // The mapping is deliberately kept: call.recording.saved arrives
          // after the caller hangs up, and dropping it here would leave the
          // message with no owner. It is removed when the recording lands.
          break;
        }

        // The message is finished and Telnyx has the audio: file it against
        // the recruiter whose mailbox took it, then forget the leg.
        case 'call.recording.saved': {
          const ownerId = this.voicemailed.get(callControlId)?.userId;
          if (ownerId) {
            const url: string | undefined =
              payload?.recording_urls?.mp3 ?? payload?.public_recording_urls?.mp3;
            // The message belongs to whichever tenant owns the mailbox it was
            // left in. There is no tenant in scope here, so it is read off the
            // recruiter rather than inferred.
            const owner = await this.usersRepo.findOne({ where: { id: ownerId } });
            if (url && owner) {
              await this.voicemails.record({
                tenantId: owner.tenantId,
                userId: ownerId,
                fromNumber: payload?.from ?? 'Unknown',
                sourceUrl: url,
                durationSeconds: Math.round(
                  (payload?.recording_ended_at && payload?.recording_started_at
                    ? (new Date(payload.recording_ended_at).getTime() -
                        new Date(payload.recording_started_at).getTime()) / 1000
                    : 0) || 0,
                ),
                externalId: payload?.recording_id ?? callControlId,
              });
              await this.support.noteVoicemail(callControlId, url);
            }
            this.voicemailed.delete(callControlId);
          }
          break;
        }

        case 'call.gather.ended': {
          const digit: string = payload?.digits ?? '';
          // The menu the caller just heard was built for the tenant that owns
          // the number they dialled, so their digit has to be resolved against
          // the same one.
          const tenantId = await this.resolveTenantId(payload?.to);
          // No digits means the caller waited — that is the operator request.
          if (!digit) {
            await this.transferToOperator(callControlId, payload?.to, tenantId);
          } else {
            await this.routeDigit(callControlId, digit, payload?.to, tenantId);
          }
          break;
        }

        default:
          break;
      }
    } catch (err) {
      this.logger.error(`Voice webhook ${type} failed: ${(err as Error).message}`);
    }
    return { received: true };
  }

  /**
   * Hand the caller to the AI operator. False means the AI is off for this
   * number or could not take the call, and the caller still needs the menu —
   * which is also the answer to anything going wrong on the way.
   */
  private async sendToAiOperator(
    callControlId: string,
    from: string | undefined,
    to: string | undefined,
    tenantId: string | null,
  ): Promise<boolean> {
    try {
      const ai = await this.support.announce(callControlId, from, { provider: 'telnyx', to, tenantId });
      if (!ai) return false;
      // Covers the couple of seconds it takes the AI to pick up.
      await this.telnyx.speak(callControlId, 'Please hold for a moment.');
      const handed = await this.telnyx.transferToSip(
        callControlId,
        ai.sipUri,
        { username: ai.username, password: ai.password },
        JSON.stringify({ ai: ai.taskId, leg: callControlId }),
        AI_ANSWER_SECONDS,
      );
      if (!handed) await this.support.abandon(ai.taskId).catch(() => undefined);
      return handed;
    } catch (err) {
      this.logger.warn(`AI operator hand-over failed, using the menu: ${(err as Error).message}`);
      return false;
    }
  }

  private async playMenu(callControlId: string, tenantId: string | null): Promise<void> {
    const [recruiters, cfg] = await Promise.all([
      this.recruitersByDigit(tenantId),
      this.settings.getProviderSettings('telnyx'),
    ]);

    const options = [...recruiters.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([digit, user]) => `For ${user.name}, press ${digit}.`)
      .join(' ');

    // {options} lets the admin place the extension list inside their own wording.
    const template: string = cfg.ivrGreeting || DEFAULT_GREETING;
    const prompt = template.includes('{options}')
      ? template.replace('{options}', options)
      : `${template} ${options}`.trim();

    if (recruiters.size === 0) {
      // Nobody has a digit — go straight to whoever answers the main line.
      await this.telnyx.speak(callControlId, template.replace('{options}', '').trim());
      await this.transferToOperator(callControlId, undefined, tenantId);
      return;
    }
    await this.telnyx.gatherDigits(callControlId, prompt, [...recruiters.keys()].join(''));
  }

  /**
   * Nobody pressed a digit (or no extensions exist): ring the operator. Falls
   * back to the first extension so a caller is never dropped in silence.
   */
  private async transferToOperator(
    callControlId: string,
    boardNumber?: string,
    tenantId?: string | null,
  ): Promise<void> {
    const cfg = await this.settings.getProviderSettings('telnyx');
    let operator: User | null = null;

    if (cfg.operatorUserId) {
      operator = await this.usersRepo.findOne({ where: { id: cfg.operatorUserId } });
      // The configured operator is a single platform-wide setting. Ringing them
      // for a different customer's call would hand that call to a stranger.
      if (operator && tenantId && operator.tenantId !== tenantId) operator = null;
    }
    if (!operator) {
      const recruiters = await this.recruitersByDigit(tenantId ?? null);
      operator = [...recruiters.values()][0] ?? null;
    }

    const destination = operator ? destinationFor(operator) : undefined;
    if (!destination) {
      await this.telnyx.speak(
        callControlId,
        'Sorry, nobody is available to take your call right now. Please try again later.',
      );
      await this.telnyx.hangup(callControlId);
      return;
    }

    await this.telnyx.speak(callControlId, 'Connecting you to an operator.');
    await this.telnyx.transfer(
      callControlId,
      destination,
      boardNumber,
      operator ? JSON.stringify({ vm: operator.id, leg: callControlId }) : undefined,
      operator ? ringSecondsFor(operator) : 30,
    );
  }

  /**
   * After the AI operator: ring the team member the caller asked for by
   * name, or the operator when nobody (or more than one person) matches.
   */
  private async handToPerson(
    callControlId: string,
    person?: string,
    boardNumber?: string,
    tenantId?: string | null,
  ) {
    const target = person ? await this.support.findPerson(person, tenantId) : null;
    const destination = target ? destinationFor(target) : undefined;
    if (!target || !destination) {
      await this.transferToOperator(callControlId, boardNumber, tenantId);
      return;
    }
    // Never ring someone from another customer because a caller said a name
    // that happens to match.
    if (tenantId && target.tenantId !== tenantId) {
      await this.transferToOperator(callControlId, boardNumber, tenantId);
      return;
    }
    await this.telnyx.speak(callControlId, `Connecting you to ${target.name}.`);
    await this.telnyx.transfer(
      callControlId,
      destination,
      boardNumber,
      JSON.stringify({ vm: target.id, leg: callControlId }),
      ringSecondsFor(target),
    );
  }

  private async routeDigit(
    callControlId: string,
    digit: string,
    boardNumber?: string,
    tenantId?: string | null,
  ) {
    const recruiters = await this.recruitersByDigit(tenantId ?? null);
    const target = recruiters.get(digit);
    if (!target) {
      await this.telnyx.speak(callControlId, 'That extension is unavailable. Goodbye.');
      await this.telnyx.hangup(callControlId);
      return;
    }

    const destination = destinationFor(target);
    if (!destination) {
      // Nowhere to ring, but the recruiter can still take a message.
      await this.toVoicemail(callControlId, target);
      return;
    }

    await this.telnyx.speak(callControlId, `Connecting you to ${target.name}.`);
    // Keep the board line as caller ID so the recruiter sees which line rang.
    await this.telnyx.transfer(
      callControlId,
      destination,
      boardNumber,
      JSON.stringify({ vm: target.id, leg: callControlId }),
      ringSecondsFor(target),
    );
  }

  /**
   * Play the recruiter's own greeting and record a message. Falls back to a
   * generic line so a caller is never dropped in silence.
   */
  private async toVoicemail(callControlId: string, user: User): Promise<void> {
    const greeting =
      user.providerConfig?.voicemailGreeting?.trim() ||
      `You have reached ${user.name}. Please leave a message after the tone.`;
    this.voicemailed.set(callControlId, { userId: user.id, at: Date.now() });
    await this.telnyx.recordVoicemail(callControlId, greeting);
  }

  /**
   * Which tenant owns the number that was called.
   *
   * Tried in order: the recruiter whose direct line it is, then the tenant that
   * has it reserved (a main/board line), then the platform's own tenant — which
   * is where a number that predates tenanted provisioning lives, so the single
   * shared line keeps behaving as it did.
   */
  private async resolveTenantId(toNumber?: string): Promise<string | null> {
    if (toNumber) {
      const owner = await this.usersRepo
        .createQueryBuilder('u')
        .where(`u."providerConfig" ->> 'telnyxNumber' = :number`, { number: toNumber })
        .getOne();
      if (owner) return owner.tenantId;

      const reserved = await this.tenantsRepo
        .createQueryBuilder('t')
        .where(':number = ANY(string_to_array(t."reservedNumbers", \',\'))', { number: toNumber })
        .getOne();
      if (reserved) return reserved.id;
    }

    const platform = await this.tenantsRepo.findOne({ where: { slug: 'default' } });
    return platform?.id ?? null;
  }

  /**
   * Users with a menu digit assigned, keyed by that digit — for one tenant
   * only, or the whole platform would answer one customer's line with every
   * other customer's recruiters on the menu.
   */
  private async recruitersByDigit(tenantId: string | null): Promise<Map<string, User>> {
    const users = await this.usersRepo.find({
      where: tenantId
        ? { status: 'active' as any, tenantId }
        : { status: 'active' as any },
    });
    const map = new Map<string, User>();
    for (const user of users) {
      const digit = user.providerConfig?.ivrDigit;
      if (digit && /^[1-9]$/.test(String(digit))) map.set(String(digit), user);
    }
    return map;
  }
}
