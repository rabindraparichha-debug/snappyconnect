import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { Role, TenantStatus } from '../common/enums';
import { SettingsService } from '../settings/settings.service';
import { User } from '../users/user.entity';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { UpdateTenantDto } from './dto/update-tenant.dto';
import { TenantsService } from './tenants.service';

class SetTenantStatusDto {
  @IsEnum(TenantStatus)
  status: TenantStatus;
}

class TenantNumberDto {
  @IsString()
  @Matches(/^\+[1-9]\d{6,14}$/, { message: 'phoneNumber must be in E.164 form, e.g. +13325551234' })
  phoneNumber: string;
}

/** Credentials for a customer's own Telnyx account. */
class ConnectCallingAccountDto {
  @IsString()
  @MaxLength(200)
  apiKey: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  connectionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  messagingProfileId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  fromNumber?: string;
}

@ApiTags('tenants')
@ApiBearerAuth()
@Controller('tenants')
export class TenantsController {
  constructor(
    private readonly tenantsService: TenantsService,
    private readonly settings: SettingsService,
  ) {}

  /** Platform operator: provision a new customer. */
  @Post()
  @Roles(Role.SUPER_ADMIN)
  create(@Body() dto: CreateTenantDto) {
    return this.tenantsService.create(dto);
  }

  @Get()
  @Roles(Role.SUPER_ADMIN)
  findAll() {
    return this.tenantsService.findAll();
  }

  /** Resolve an ATS company id to its calling tenant. */
  @Get('by-external-ref')
  @Roles(Role.SUPER_ADMIN)
  findByExternalRef(@Query('ref') ref: string) {
    return this.tenantsService.findByExternalRef(ref);
  }

  /**
   * The signed-in user's own tenant — what the company settings screen reads.
   * Available to any authenticated user; no id is accepted, so it cannot be
   * pointed at somebody else's account.
   */
  @Get('me')
  async findOwn(@CurrentUser() user: User) {
    const tenant = await this.tenantsService.findById(user.tenantId);
    const seats = await this.tenantsService.seatUsage(user.tenantId);
    return { ...tenant, seats };
  }

  /**
   * The calling account this customer's traffic goes through.
   *
   * Connecting their own Telnyx account is what moves a customer off the
   * platform's account and onto their own bill. Scoped to the caller's own
   * tenant and to Telnyx alone: shared infrastructure (the UAE box, the
   * gateway) stays platform-level whoever is paying.
   */
  @Get('me/calling-account')
  async callingAccount(@CurrentUser() user: User) {
    const mode = await this.settings.billingMode(user.tenantId);
    const shown = await this.settings.getMaskedProviderSettings('telnyx');
    return {
      mode,
      apiKey: shown.apiKey ?? null,
      connectionId: shown.connectionId ?? null,
      messagingProfileId: shown.messagingProfileId ?? null,
      fromNumber: shown.fromNumber ?? null,
    };
  }

  @Put('me/calling-account')
  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  async connectCallingAccount(
    @CurrentUser() user: User,
    @Body() dto: ConnectCallingAccountDto,
  ) {
    await this.settings.updateProviderSettings('telnyx', {
      apiKey: dto.apiKey,
      connectionId: dto.connectionId,
      messagingProfileId: dto.messagingProfileId,
      fromNumber: dto.fromNumber,
    });
    return this.callingAccount(user);
  }

  @Get(':id')
  @Roles(Role.SUPER_ADMIN)
  findById(@Param('id', ParseUUIDPipe) id: string) {
    return this.tenantsService.findById(id);
  }

  @Get(':id/seats')
  @Roles(Role.SUPER_ADMIN)
  seats(@Param('id', ParseUUIDPipe) id: string) {
    return this.tenantsService.seatUsage(id);
  }

  @Patch(':id')
  @Roles(Role.SUPER_ADMIN)
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTenantDto) {
    return this.tenantsService.update(id, dto);
  }

  @Patch(':id/status')
  @Roles(Role.SUPER_ADMIN)
  setStatus(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SetTenantStatusDto) {
    return this.tenantsService.setStatus(id, dto.status);
  }

  /** Set a number on the shared Telnyx account aside for this tenant. */
  @Post(':id/numbers')
  @Roles(Role.SUPER_ADMIN)
  reserveNumber(@Param('id', ParseUUIDPipe) id: string, @Body() dto: TenantNumberDto) {
    return this.tenantsService.reserveNumber(id, dto.phoneNumber);
  }

  @Delete(':id/numbers/:phoneNumber')
  @Roles(Role.SUPER_ADMIN)
  releaseNumber(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('phoneNumber') phoneNumber: string,
  ) {
    return this.tenantsService.releaseNumber(id, phoneNumber);
  }
}
