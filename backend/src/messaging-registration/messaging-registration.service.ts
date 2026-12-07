import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TenantContext } from '../common/tenant-context';
import { MessagingRegistration, RegistrationStatus } from './messaging-registration.entity';

/** Fields a filing cannot proceed without. */
const REQUIRED: (keyof MessagingRegistration)[] = [
  'legalName',
  'taxId',
  'entityType',
  'country',
  'addressLine',
  'city',
  'state',
  'postalCode',
  'contactName',
  'contactEmail',
  'contactPhone',
  'useCase',
  'sampleMessage1',
  'optInDescription',
];

const EDITABLE: (keyof MessagingRegistration)[] = [
  ...REQUIRED,
  'displayName',
  'website',
  'vertical',
  'sampleMessage2',
  'optInUrl',
  'estimatedDailyMessages',
];

@Injectable()
export class MessagingRegistrationService {
  constructor(
    @InjectRepository(MessagingRegistration)
    private readonly repo: Repository<MessagingRegistration>,
    private readonly tenantContext: TenantContext,
  ) {}

  /** The customer's own form, created empty on first view. */
  async forTenant(tenantId: string): Promise<MessagingRegistration> {
    const existing = await this.tenantContext.runUnscoped(() =>
      this.repo.findOne({ where: { tenantId } }),
    );
    if (existing) return existing;
    return this.tenantContext.runUnscoped(() =>
      this.repo.save(this.repo.create({ tenantId, status: 'draft' })),
    );
  }

  /** What is still missing before this can be filed. */
  missingFields(reg: MessagingRegistration): string[] {
    return REQUIRED.filter((field) => {
      const value = reg[field];
      return value === null || value === undefined || String(value).trim() === '';
    }) as string[];
  }

  async save(
    tenantId: string,
    patch: Partial<MessagingRegistration>,
  ): Promise<MessagingRegistration> {
    const reg = await this.forTenant(tenantId);
    // Once it is with the registry, edits would silently diverge from what was
    // actually filed.
    if (reg.status === 'filed' || reg.status === 'approved') {
      throw new ForbiddenException(
        'This registration has been filed. Ask support to reopen it before changing anything.',
      );
    }
    for (const field of EDITABLE) {
      if (field in patch) (reg as any)[field] = (patch as any)[field];
    }
    if (reg.status === 'rejected') reg.status = 'draft';
    return this.tenantContext.runUnscoped(() => this.repo.save(reg));
  }

  /** The customer hands it over; the operator files it. */
  async submit(tenantId: string): Promise<MessagingRegistration> {
    const reg = await this.forTenant(tenantId);
    const missing = this.missingFields(reg);
    if (missing.length) {
      throw new BadRequestException(
        `Still needed before this can be filed: ${missing.join(', ')}.`,
      );
    }
    reg.status = 'submitted';
    reg.submittedAt = new Date();
    reg.reviewNote = null;
    return this.tenantContext.runUnscoped(() => this.repo.save(reg));
  }

  // ----- Operator side -----

  async list(): Promise<MessagingRegistration[]> {
    return this.tenantContext.runUnscoped(() =>
      this.repo.find({ order: { submittedAt: 'DESC', createdAt: 'DESC' }, take: 200 }),
    );
  }

  async setStatus(
    id: string,
    status: RegistrationStatus,
    detail: { note?: string; brandId?: string; campaignId?: string } = {},
  ): Promise<MessagingRegistration> {
    const reg = await this.tenantContext.runUnscoped(() => this.repo.findOne({ where: { id } }));
    if (!reg) throw new NotFoundException('That registration no longer exists.');
    reg.status = status;
    if (detail.note !== undefined) reg.reviewNote = detail.note || null;
    if (detail.brandId !== undefined) reg.brandId = detail.brandId || null;
    if (detail.campaignId !== undefined) reg.campaignId = detail.campaignId || null;
    return this.tenantContext.runUnscoped(() => this.repo.save(reg));
  }
}
