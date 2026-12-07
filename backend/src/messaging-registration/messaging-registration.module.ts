import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MessagingRegistration } from './messaging-registration.entity';
import { MessagingRegistrationController } from './messaging-registration.controller';
import { MessagingRegistrationService } from './messaging-registration.service';

@Module({
  imports: [TypeOrmModule.forFeature([MessagingRegistration])],
  controllers: [MessagingRegistrationController],
  providers: [MessagingRegistrationService],
  exports: [MessagingRegistrationService],
})
export class MessagingRegistrationModule {}
