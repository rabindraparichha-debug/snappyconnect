import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums';
import { User } from '../users/user.entity';
import { MessagingRegistration, RegistrationStatus } from './messaging-registration.entity';
import { MessagingRegistrationService } from './messaging-registration.service';

class ReviewDto {
  @IsIn(['draft', 'submitted', 'filed', 'approved', 'rejected'])
  status: RegistrationStatus;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  brandId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  campaignId?: string;
}

/**
 * US text-message registration (10DLC): the customer supplies the facts only
 * they know, the operator files it with the registry.
 */
@ApiTags('Messaging registration')
@ApiBearerAuth()
@Controller('messaging-registration')
export class MessagingRegistrationController {
  constructor(private readonly registrations: MessagingRegistrationService) {}

  /** The caller's own form, with what is still outstanding. */
  @Get('me')
  async mine(@CurrentUser() user: User) {
    const reg = await this.registrations.forTenant(user.tenantId);
    return { ...reg, missing: this.registrations.missingFields(reg) };
  }

  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  @Patch('me')
  async save(@CurrentUser() user: User, @Body() patch: Partial<MessagingRegistration>) {
    const reg = await this.registrations.save(user.tenantId, patch);
    return { ...reg, missing: this.registrations.missingFields(reg) };
  }

  @Roles(Role.ADMIN, Role.SUPER_ADMIN)
  @Post('me/submit')
  async submit(@CurrentUser() user: User) {
    const reg = await this.registrations.submit(user.tenantId);
    return { ...reg, missing: this.registrations.missingFields(reg) };
  }

  /** Everything waiting to be filed, for the operator. */
  @Roles(Role.SUPER_ADMIN)
  @Get()
  list() {
    return this.registrations.list();
  }

  @Roles(Role.SUPER_ADMIN)
  @Patch(':id/review')
  review(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewDto) {
    return this.registrations.setStatus(id, dto.status, dto);
  }
}
