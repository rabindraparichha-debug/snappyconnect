import {
  BadRequestException,
  ForbiddenException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums';
import { SettingsService } from '../settings/settings.service';
import { User } from '../users/user.entity';
import { AsteriskAmiService } from './asterisk-ami.service';
import { TelnyxApiService } from './telnyx-api.service';
import { TenantContext } from '../common/tenant-context';
import { InjectTenantRepository } from '../common/tenant-orm.module';

/** {options} is replaced with the live extension list when the call comes in. */
export const DEFAULT_GREETING =
  'Welcome to SnappyHires. {options} If you know the extension, please press it now, ' +
  'or stay on the line and an operator will answer.';

class ExtensionRulesDto {
  /** Spoken to callers who reach voicemail. Blank uses a generic greeting. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  voicemailGreeting?: string;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(60)
  ringSeconds?: number;
}

class BuyNumberDto {
  @Matches(/^\d{3}$/, { message: 'areaCode must be 3 digits' })
  areaCode: string;

  /** A specific number from the search results; omit to take the first match. */
  @IsOptional()
  @IsString()
  phoneNumber?: string;
}

class BoardLineDto {
  @IsString()
  phoneNumber: string;
}

class CallerNameDto {
  /** Up to 15 letters, digits or spaces (the CNAM limit). Null or blank lists no name. */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9 .&-]{0,15}$/, {
    message: 'Caller name must be at most 15 letters, numbers or spaces',
  })
  name?: string | null;
}

class ExtensionDto {
  @IsString()
  userId: string;

  @Matches(/^[1-9]$/, { message: 'digit must be 1-9' })
  digit: string;
}

/** The Dinstar's eight SIM slots. */
export const SIM_PORTS = [1, 2, 3, 4, 5, 6, 7, 8];

/** Recruiters per SIM — three extensions share each SIM card. */
export const EXTENSIONS_PER_SIM_PORT = 3;

/** First SIP extension in the recruiter range. */
const FIRST_EXTENSION = 2001;

/** The three extensions that dial out on a given SIM port. */
export function simPortExtensions(port: number): string[] {
  const base = FIRST_EXTENSION + (port - 1) * EXTENSIONS_PER_SIM_PORT;
  return Array.from({ length: EXTENSIONS_PER_SIM_PORT }, (_, i) => String(base + i));
}

/** Which SIM port an extension belongs to, or null if it is outside the range. */
export function simPortForExtension(exten: string): number | null {
  if (!/^\d+$/.test(exten)) return null;
  const offset = Number(exten) - FIRST_EXTENSION;
  if (offset < 0) return null;
  const port = Math.floor(offset / EXTENSIONS_PER_SIM_PORT) + 1;
  return SIM_PORTS.includes(port) ? port : null;
}

class SimPortLabelDto {
  @IsInt()
  @Min(1)
  @Max(SIM_PORTS.length)
  port: number;

  /** The SIM's own number, for the admin's reference. Empty clears it. */
  @IsString()
  label: string;
}

class SimPinningDto {
  @IsBoolean()
  enabled: boolean;
}

class AssignSimExtensionDto {
  @IsString()
  userId: string;

  @Matches(/^\d{4}$/, { message: 'exten must be a 4-digit extension' })
  exten: string;
}

class IvrSettingsDto {
  /** Spoken greeting. {options} expands to the live extension list. */
  @IsOptional()
  @IsString()
  ivrGreeting?: string;

  /** User who answers when the caller presses nothing ("the operator"). */
  @IsOptional()
  @IsString()
  operatorUserId?: string;
}

class SupportSettingsDto {
  /** The AI operator answers the support numbers first. */
  @IsOptional()
  @IsBoolean()
  aiEnabled?: boolean;

  /** The AI operator also answers calls to the UAE SIM. */
  @IsOptional()
  @IsBoolean()
  uaeEnabled?: boolean;

  /** Dialled numbers that are the support line. Empty = the board line. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  numbers?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(120)
  companyName?: string;

  /** Spoken word for word when the AI picks up. Empty = the default. */
  @IsOptional()
  @IsString()
  @MaxLength(600)
  greeting?: string;

  /** What the AI knows: products, hours, policies. */
  @IsOptional()
  @IsString()
  @MaxLength(60000)
  instructions?: string;
}

class RecordingSettingsDto {
  /** Carrier-side recording at Telnyx (billed per minute). */
  @IsOptional()
  @IsBoolean()
  usaEnabled?: boolean;

  /** Free capture in the recruiter's browser, uploaded to our storage. */
  @IsOptional()
  @IsBoolean()
  browserRecording?: boolean;
}

/**
 * Admin view of the Telnyx numbers on the account: who owns each one, which
 * one answers as the board line, and buying more — so phone-system changes
 * don't need the Telnyx portal.
 */
@ApiTags('Phone numbers')
@ApiBearerAuth()
@Controller('numbers')
@Roles(Role.ADMIN)
export class NumbersController {
  constructor(
    private readonly telnyx: TelnyxApiService,
    private readonly settings: SettingsService,
    private readonly ami: AsteriskAmiService,
    @InjectTenantRepository(User)
    private readonly usersRepo: Repository<User>,
    private readonly tenantContext: TenantContext,
  ) {}

  /** Every number on the account with what it is used for. */
  @Get()
  async list() {
    const [numbers, users, cfg] = await Promise.all([
      this.telnyx.listNumbers(),
      this.usersRepo.find(),
      this.settings.getProviderSettings('telnyx'),
    ]);

    const owners = new Map<string, User>();
    for (const user of users) {
      const number = user.providerConfig?.telnyxNumber;
      if (number) owners.set(number, user);
    }

    // Caller names live on each number at Telnyx. A failed lookup is shown
    // as unavailable instead of breaking the whole list.
    const callerNames = await Promise.all(
      numbers.map((n) => this.telnyx.getCallerName(n.phoneNumber).catch(() => undefined)),
    );

    return numbers.map((n, i) => {
      const owner = owners.get(n.phoneNumber);
      return {
        phoneNumber: n.phoneNumber,
        connectionId: n.connectionId,
        assignedTo: owner ? { id: owner.id, name: owner.name, email: owner.email } : null,
        isBoardLine: cfg.boardLineNumber === n.phoneNumber,
        isDefaultCallerId: cfg.fromNumber === n.phoneNumber,
        callerName: callerNames[i] ?? null,
        ...(callerNames[i] === undefined ? { callerNameError: true } : {}),
      };
    });
  }

  /**
   * Set the name people see when this number calls them, or none at all.
   * It belongs to the number, not the call — so an RPO can give a client's
   * dedicated number that client's name. Carriers pick changes up from
   * their caller-ID databases over a few days, not instantly.
   */
  @Patch(':phoneNumber/caller-name')
  async setCallerName(@Param('phoneNumber') phoneNumber: string, @Body() dto: CallerNameDto) {
    // Carriers display CNAM in capitals; store it the way it will appear.
    const name = dto.name?.trim() ? dto.name.trim().toUpperCase() : null;
    await this.telnyx.setCallerName(phoneNumber, name);
    return { phoneNumber, callerName: name };
  }

  /** Numbers for sale in an area code (nothing is bought until you pick one). */
  @Get('available')
  search(@Query('areaCode') areaCode = '332') {
    return this.telnyx.searchAvailable(areaCode);
  }

  @Post('buy')
  async buy(@Body() dto: BuyNumberDto) {
    const phoneNumber = await this.telnyx.purchaseNumber(dto.areaCode, dto.phoneNumber);
    return { phoneNumber };
  }

  /**
   * Point a number at the IVR: creates the Call Control application on first
   * use, attaches the number to it, and remembers it as the board line.
   */
  @Post('board-line')
  async setBoardLine(@Body() dto: BoardLineDto) {
    const cfg = await this.settings.getProviderSettings('telnyx');
    const webhookUrl = `${process.env.PUBLIC_API_URL ?? 'https://call.snappyhires.com/api/v1'}/webhooks/telnyx-voice`;

    let appId: string | undefined = cfg.callControlAppId;
    if (!appId) {
      const existing = await this.telnyx.listCallControlApps();
      appId = existing.find((a) => a.webhookUrl === webhookUrl)?.id;
    }
    if (!appId) {
      const created = await this.telnyx.createCallControlApp('SnappyConnect IVR', webhookUrl);
      appId = created.id;
    }

    await this.telnyx.assignNumberToConnection(dto.phoneNumber, appId);
    await this.settings.updateProviderSettings('telnyx', {
      callControlAppId: appId,
      boardLineNumber: dto.phoneNumber,
    });
    return { phoneNumber: dto.phoneNumber, callControlAppId: appId, webhookUrl };
  }

  // ----- Call recording -----

  /** Whether USA (Telnyx) calls are recorded. UAE records on our own PBX. */
  @Get('recording')
  async recordingSettings() {
    const cfg = await this.settings.getProviderSettings('telnyx');
    return {
      // Browser capture is free, so it is the default for USA calls.
      browserRecording: cfg.browserRecording !== false,
      usaEnabled: Boolean(cfg.recordingEnabled),
      uaeEnabled: true,
    };
  }

  @Post('recording')
  async setRecording(@Body() dto: RecordingSettingsDto) {
    if (dto.usaEnabled !== undefined) {
      const profiles = await this.telnyx.listOutboundVoiceProfiles();
      for (const profile of profiles) {
        await this.telnyx.setOutboundRecording(profile.id, dto.usaEnabled);
      }
      await this.settings.updateProviderSettings('telnyx', { recordingEnabled: dto.usaEnabled });
    }
    if (dto.browserRecording !== undefined) {
      await this.settings.updateProviderSettings('telnyx', {
        browserRecording: dto.browserRecording,
      });
    }
    return this.recordingSettings();
  }

  // ----- Board-line extensions & greeting -----

  /** Everything the board line needs: greeting, operator, and the menu. */
  @Get('ivr')
  async ivr() {
    const [cfg, users] = await Promise.all([
      this.settings.getProviderSettings('telnyx'),
      this.usersRepo.find(),
    ]);

    const extensions = users
      .filter((u) => u.providerConfig?.ivrDigit)
      .map((u) => ({
        digit: String(u.providerConfig.ivrDigit),
        userId: u.id,
        name: u.name,
        email: u.email,
        ringsTo: u.providerConfig?.telnyxNumber ?? u.mobileNumber ?? null,
        voicemailGreeting: u.providerConfig?.voicemailGreeting ?? '',
        ringSeconds: Number(u.providerConfig?.ringSeconds) || 25,
      }))
      .sort((a, b) => a.digit.localeCompare(b.digit));

    return {
      boardLineNumber: cfg.boardLineNumber ?? null,
      greeting: cfg.ivrGreeting ?? DEFAULT_GREETING,
      operatorUserId: cfg.operatorUserId ?? null,
      extensions,
    };
  }

  @Post('ivr')
  async updateIvr(@Body() dto: IvrSettingsDto) {
    await this.settings.updateProviderSettings('telnyx', {
      ...(dto.ivrGreeting !== undefined ? { ivrGreeting: dto.ivrGreeting } : {}),
      ...(dto.operatorUserId !== undefined ? { operatorUserId: dto.operatorUserId } : {}),
    });
    return this.ivr();
  }

  // ----- Support line (AI operator first, then a person) -----

  /**
   * The support line runs on the platform's own numbers and its Dubai PBX, so
   * only the platform's admins see or change it. A customer's admin gets
   * `managed: false` and nothing else — not our greeting or what the AI knows.
   */
  private async supportIsOurs(): Promise<boolean> {
    const tenantId = this.tenantContext.tenantId;
    return !tenantId || (await this.settings.isPlatformTenant(tenantId));
  }

  @Get('support')
  async support() {
    if (!(await this.supportIsOurs())) return { managed: false };
    const [support, telnyx] = await Promise.all([
      this.settings.getProviderSettings('support'),
      this.settings.getProviderSettings('telnyx'),
    ]);
    return {
      managed: true,
      aiEnabled: Boolean(support.aiEnabled),
      uaeEnabled: Boolean(support.uaeEnabled),
      numbers: Array.isArray(support.numbers) ? support.numbers : [],
      boardLineNumber: telnyx.boardLineNumber ?? null,
      companyName: support.companyName ?? 'SnappyHires',
      greeting: support.greeting ?? '',
      instructions: support.instructions ?? '',
      operatorUserId: telnyx.operatorUserId ?? null,
      // Without a voice-platform key the AI cannot answer, whatever is saved.
      aiAvailable: Boolean(process.env.VOICE_PLATFORM_KEY),
    };
  }

  @Post('support')
  async updateSupport(@Body() dto: SupportSettingsDto) {
    if (!(await this.supportIsOurs())) {
      throw new ForbiddenException('The support line is run by the platform.');
    }
    await this.settings.updateProviderSettings('support', {
      ...(dto.aiEnabled !== undefined ? { aiEnabled: dto.aiEnabled } : {}),
      ...(dto.uaeEnabled !== undefined ? { uaeEnabled: dto.uaeEnabled } : {}),
      ...(dto.numbers !== undefined
        ? { numbers: dto.numbers.map((n) => n.trim()).filter(Boolean) }
        : {}),
      ...(dto.companyName !== undefined ? { companyName: dto.companyName.trim() } : {}),
      ...(dto.greeting !== undefined ? { greeting: dto.greeting.trim() } : {}),
      ...(dto.instructions !== undefined ? { instructions: dto.instructions } : {}),
    });
    return this.support();
  }

  /** Give a user a menu digit (replacing whoever held it). */
  @Post('extensions')
  async setExtension(@Body() dto: ExtensionDto) {
    const user = await this.usersRepo.findOne({ where: { id: dto.userId } });
    if (!user) throw new BadRequestException('User not found');

    const holder = await this.usersRepo.find();
    for (const other of holder) {
      if (other.id !== user.id && String(other.providerConfig?.ivrDigit) === dto.digit) {
        other.providerConfig = { ...(other.providerConfig ?? {}), ivrDigit: undefined };
        delete other.providerConfig.ivrDigit;
        await this.usersRepo.save(other);
      }
    }

    user.providerConfig = { ...(user.providerConfig ?? {}), ivrDigit: dto.digit };
    await this.usersRepo.save(user);
    return this.ivr();
  }

  /**
   * Per-recruiter answering rules: their own voicemail greeting and how long
   * their line rings before callers are offered it.
   */
  @Patch('extensions/:userId')
  async setExtensionRules(@Param('userId') userId: string, @Body() dto: ExtensionRulesDto) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user) throw new BadRequestException('User not found');

    const cfg = { ...(user.providerConfig ?? {}) };
    if (dto.voicemailGreeting !== undefined) cfg.voicemailGreeting = dto.voicemailGreeting.trim();
    if (dto.ringSeconds !== undefined) cfg.ringSeconds = dto.ringSeconds;
    // Any forwarding left over from an earlier build must not keep billing.
    delete cfg.forwardTo;
    delete cfg.forwardEnabled;

    user.providerConfig = cfg;
    await this.usersRepo.save(user);
    return this.ivr();
  }

  @Delete('extensions/:userId')
  async removeExtension(@Param('userId') userId: string) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (user) {
      const cfg = { ...(user.providerConfig ?? {}) };
      delete cfg.ivrDigit;
      user.providerConfig = cfg;
      await this.usersRepo.save(user);
    }
    return this.ivr();
  }

  // ----- Dinstar SIM ports (UAE) -----

  /**
   * The eight Dinstar SIM slots, each with the three SIP extensions that dial
   * out on it and whoever holds them. Labels (the SIM's own number) are admin
   * -entered; the extension numbering is fixed by `simPortExtensions`.
   */
  @Get('sim-ports')
  async simPorts() {
    const [users, cfg] = await Promise.all([
      this.usersRepo.find(),
      this.settings.getProviderSettings('dinstar'),
    ]);
    const labels: Record<string, string> = cfg.simPortLabels ?? {};

    return {
      // Pinning rides the UCM's `_8X.` outbound route. Until that exists a
      // pinned call is answered with 404, so the UI warns before assigning.
      pinningReady: cfg.pinningReady === true,
      ports: SIM_PORTS.map((port) => ({
        port,
        label: labels[String(port)] ?? '',
        extensions: simPortExtensions(port).map((exten) => {
          const holder = users.find((u) => u.providerConfig?.sipUsername === exten);
          return {
            exten,
            userId: holder?.id ?? null,
            userName: holder?.name ?? null,
            // A pinned recruiter with no SIP password cannot register at all.
            missingSipPassword: holder ? !holder.providerConfig?.sipPassword : false,
          };
        }),
      })),
    };
  }

  /** Record the SIM card's own number against a port, for the admin's reference. */
  @Post('sim-ports/label')
  async setSimPortLabel(@Body() dto: SimPortLabelDto) {
    const cfg = await this.settings.getProviderSettings('dinstar');
    const labels: Record<string, string> = { ...(cfg.simPortLabels ?? {}) };
    if (dto.label) labels[String(dto.port)] = dto.label;
    else delete labels[String(dto.port)];
    await this.settings.updateProviderSettings('dinstar', { simPortLabels: labels });
    return this.simPorts();
  }

  /** Turn SIM pinning on once the UCM `_8X.` route and Dinstar rules exist. */
  @Post('sim-ports/pinning')
  async setPinning(@Body() dto: SimPinningDto) {
    await this.settings.updateProviderSettings('dinstar', { pinningReady: dto.enabled });
    // Push every stored assignment into (or out of) Asterisk so the switch
    // takes effect immediately rather than on each recruiter's next edit.
    const users = await this.usersRepo.find();
    for (const u of users) {
      const exten: string | undefined = u.providerConfig?.sipUsername;
      const port: number | undefined = u.providerConfig?.simPort;
      if (!exten || !port) continue;
      await (dto.enabled
        ? this.ami.setSimPort(exten, port)
        : this.ami.clearSimPort(exten)
      ).catch(() => undefined);
    }
    return this.simPorts();
  }

  /**
   * Give a recruiter one of a port's extensions. This both assigns the SIP
   * account and pins their outbound calls to that SIM, so the two can never
   * drift apart. Whoever held the extension is released first.
   */
  @Post('sim-ports/assign')
  async assignSimExtension(@Body() dto: AssignSimExtensionDto) {
    const port = simPortForExtension(dto.exten);
    if (port === null) {
      throw new BadRequestException(`${dto.exten} is not a SIM port extension`);
    }

    const user = await this.usersRepo.findOne({ where: { id: dto.userId } });
    if (!user) throw new BadRequestException('User not found');

    const everyone = await this.usersRepo.find();
    for (const other of everyone) {
      if (other.id === user.id) continue;
      if (other.providerConfig?.sipUsername !== dto.exten) continue;
      const cfg = { ...(other.providerConfig ?? {}) };
      delete cfg.sipUsername;
      delete cfg.simPort;
      other.providerConfig = cfg;
      await this.usersRepo.save(other);
    }

    // Release the extension this user held before, so no stale pin is left
    // behind in Asterisk pointing their old line at a SIM.
    const previous: string | undefined = user.providerConfig?.sipUsername;
    if (previous && previous !== dto.exten) {
      await this.ami.clearSimPort(previous).catch(() => undefined);
    }

    user.providerConfig = {
      ...(user.providerConfig ?? {}),
      sipUsername: dto.exten,
      simPort: port,
    };
    await this.usersRepo.save(user);
    await this.pushSimPin(dto.exten, port);
    return this.simPorts();
  }

  /** Take an extension back; the holder keeps their account but loses the SIP line. */
  @Delete('sim-ports/assign/:exten')
  async unassignSimExtension(@Param('exten') exten: string) {
    if (simPortForExtension(exten) === null) {
      throw new BadRequestException(`${exten} is not a SIM port extension`);
    }
    const holder = (await this.usersRepo.find()).find(
      (u) => u.providerConfig?.sipUsername === exten,
    );
    if (holder) {
      const cfg = { ...(holder.providerConfig ?? {}) };
      delete cfg.sipUsername;
      delete cfg.simPort;
      holder.providerConfig = cfg;
      await this.usersRepo.save(holder);
    }
    await this.ami.clearSimPort(exten).catch(() => undefined);
    return this.simPorts();
  }

  /**
   * Push the pin into Asterisk, but only while pinning is switched on — with
   * the UCM route missing, a pinned call fails outright whereas an unpinned
   * one completes over the shared pool. The assignment is still stored either
   * way, so switching pinning on later needs no reassignment.
   */
  private async pushSimPin(exten: string, port: number): Promise<void> {
    const cfg = await this.settings.getProviderSettings('dinstar');
    const action =
      cfg.pinningReady === true
        ? this.ami.setSimPort(exten, port)
        : this.ami.clearSimPort(exten);
    await action.catch(() => undefined);
  }
}
