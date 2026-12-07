import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CallSource } from '../common/enums';
import { AsteriskProvider } from '../providers/asterisk.provider';
import { TelnyxProvider } from '../providers/telnyx.provider';
import { User } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import { CallsService } from './calls.service';
import { CompleteRequestDto } from './dto/complete-request.dto';
import { InitiateCallDto } from './dto/initiate-call.dto';
import { BulkUpdateCallsDto, LogCallDto, UpdateCallLogDto } from './dto/log-call.dto';
import { QueryCallsDto } from './dto/query-calls.dto';
import { SyncCallsDto } from './dto/sync-calls.dto';
import { CallLimitsService } from './call-limits.service';
import { TrialAllowanceService } from './trial-allowance.service';
import { RecordingsService } from './recordings.service';
import { SettingsService } from '../settings/settings.service';

@ApiTags('Calls')
@ApiBearerAuth()
@Controller('calls')
export class CallsController {
  constructor(
    private readonly callsService: CallsService,
    private readonly telnyxProvider: TelnyxProvider,
    private readonly asteriskProvider: AsteriskProvider,
    private readonly recordings: RecordingsService,
    private readonly limits: CallLimitsService,
    private readonly trial: TrialAllowanceService,
    private readonly settings: SettingsService,
    private readonly users: UsersService,
  ) {}

  // ----- Initiation -----

  @Post('initiate')
  initiate(@CurrentUser() user: User, @Body() dto: InitiateCallDto) {
    return this.callsService.initiate(
      user,
      dto.phoneNumber,
      dto.source ?? CallSource.WEB,
      dto.region,
    );
  }

  /** Same as initiate, used by the Chrome extension and external apps. */
  @Post('click-to-call')
  clickToCall(@CurrentUser() user: User, @Body() dto: InitiateCallDto) {
    return this.callsService.initiate(
      user,
      dto.phoneNumber,
      dto.source ?? CallSource.EXTENSION,
      dto.region,
    );
  }

  /** Short-lived Telnyx WebRTC token for the web/mobile dialer. */
  @Post('telnyx/token')
  async telnyxToken(@CurrentUser() user: User) {
    // Refusing the credentials is what actually stops a spent trial: the app
    // cannot register, so it cannot dial. A client-side check alone would be
    // advisory.
    await this.trial.assertAllowed(user.tenantId, 'call');
    return this.telnyxProvider.createWebRtcToken(user);
  }

  /** SIP connection details for the mobile app's built-in Asterisk softphone (UAE). */
  @Get('asterisk/config')
  async asteriskConfig(@CurrentUser() user: User) {
    // Older accounts may predate serial extension assignment — heal here.
    return this.asteriskProvider.getClientConfig(await this.users.ensureSipLine(user.id));
  }

  // ----- Client-reported call logs -----

  @Post('log')
  logCall(@CurrentUser() user: User, @Body() dto: LogCallDto) {
    return this.callsService.logCall(user, dto);
  }

  @Patch('bulk')
  bulkUpdate(@CurrentUser() user: User, @Body() dto: BulkUpdateCallsDto) {
    return this.callsService.bulkUpdate(user, dto);
  }

  @Patch('log/:id')
  updateLog(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCallLogDto,
  ) {
    return this.callsService.updateLog(user, id, dto);
  }

  // ----- Native-dialer requests (mobile app) -----

  @Get('requests/pending')
  pendingRequests(@CurrentUser() user: User) {
    return this.callsService.pendingRequests(user);
  }

  @Post('requests/:id/ack')
  ackRequest(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.callsService.ackRequest(user, id);
  }

  @Post('requests/:id/complete')
  completeRequest(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteRequestDto,
  ) {
    return this.callsService.completeRequest(user, id, dto);
  }

  @Post('requests/:id/cancel')
  @HttpCode(200)
  cancelRequest(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.callsService.cancelRequest(user, id);
  }

  // ----- Mobile bulk history sync -----

  @Post('sync')
  syncCalls(@CurrentUser() user: User, @Body() dto: SyncCallsDto) {
    return this.callsService.syncCalls(user, dto);
  }

  // ----- Contacts timeline -----

  @Get('contacts')
  contacts(
    @CurrentUser() user: User,
    @Query('q') q?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.callsService.contacts(user, {
      q,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('contacts/:phoneNumber')
  contactHistory(
    @CurrentUser() user: User,
    @Param('phoneNumber') phoneNumber: string,
  ) {
    return this.callsService.contactHistory(user, decodeURIComponent(phoneNumber));
  }

  // ----- Follow-ups -----

  @Get('follow-ups')
  followUps(
    @CurrentUser() user: User,
    @Query('limit') limit?: string,
  ) {
    return this.callsService.upcomingFollowUps(user, limit ? Number(limit) : 10);
  }

  /**
   * Whether the browser should record calls itself. Browser-side capture costs
   * nothing (the carrier never records), so this is on unless an admin
   * disables it. Readable by every signed-in user — the dialer needs it.
   */
  @Get('recording-policy')
  async recordingPolicy() {
    const cfg = await this.settings.getProviderSettings('telnyx');
    return { browserRecording: cfg.browserRecording !== false };
  }

  // ----- Recording upload -----

  @Post('log/:id/recording')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          const dir = process.env.RECORDINGS_DIR || '/opt/snappyconnect/recordings';
          if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
          cb(null, dir);
        },
        filename: (_req, file, cb) => {
          const unique = Date.now() + '-' + Math.round(Math.random() * 1e6);
          cb(null, unique + extname(file.originalname));
        },
      }),
      limits: { fileSize: 50 * 1024 * 1024 },
    }),
  )
  async uploadRecording(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    const url = `/api/v1/calls/recordings/${file.filename}`;
    await this.callsService.updateLog(user, id, { recordingUrl: url });
    return { recordingUrl: url };
  }

  @Get('recordings/:filename')
  serveRecording(
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '');
    if (this.recordings.existsLocally(safeName)) {
      res.sendFile(this.recordings.localPath(safeName));
      return;
    }
    // Older calls live only on the archive server — stream them back.
    const stream = this.recordings.archiveStream(safeName);
    if (!stream) {
      res.status(404).json({ message: 'Recording not found' });
      return;
    }
    res.setHeader('Content-Type', this.recordings.contentType(safeName));
    stream.pipe(res);
    stream.on('error', () => res.end());
  }

  /**
   * What this recruiter has left today and this month, per region.
   *
   * The apps call this before dialling so someone finds out they are at the
   * limit before the candidate's phone rings, not after.
   */
  @Get('allowance')
  async allowance(@CurrentUser() user: User) {
    return {
      regions: await this.limits.allowance(user),
      trial: await this.trial.usage(user.tenantId),
    };
  }

  // ----- History -----

  @Get('export')
  @Header('Content-Type', 'text/csv')
  async exportCsv(
    @CurrentUser() user: User,
    @Query() query: QueryCallsDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="call-history-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    return this.callsService.exportCsv(user, query);
  }

  @Get()
  findAll(@CurrentUser() user: User, @Query() query: QueryCallsDto) {
    return this.callsService.findAll(user, query);
  }
}
