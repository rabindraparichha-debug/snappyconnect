import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Tenant } from '../tenants/tenant.entity';

export type RegistrationStatus =
  | 'draft'
  | 'submitted'
  | 'filed'
  | 'approved'
  | 'rejected';

/**
 * What a customer must supply before their texts can be delivered in the US.
 *
 * US carriers require every business sending texts to register a brand and a
 * campaign (10DLC). It is the slowest part of onboarding — ours took three
 * rejections — and the questions are unfamiliar to a recruiter. So the
 * customer fills in what only they can know, and the operator files it on
 * their behalf, which is how the incumbents do it.
 *
 * Nothing here is sent to a carrier automatically: filing stays a deliberate
 * act by the operator, because a rejected registration costs a vetting fee.
 */
@Entity('messaging_registrations')
export class MessagingRegistration {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'uuid' })
  tenantId: string;

  @ManyToOne(() => Tenant, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'tenantId' })
  tenant: Tenant;

  // ----- The brand: who is sending -----

  /** Exactly as registered with the tax authority — carriers match on it. */
  @Column({ type: 'varchar', default: '' })
  legalName: string;

  /** The trading name recipients would recognise. */
  @Column({ type: 'varchar', default: '' })
  displayName: string;

  /** EIN in the US, or the local company number. */
  @Column({ type: 'varchar', default: '' })
  taxId: string;

  @Column({ type: 'varchar', default: '' })
  entityType: string;

  @Column({ type: 'varchar', default: '' })
  country: string;

  @Column({ type: 'varchar', default: '' })
  addressLine: string;

  @Column({ type: 'varchar', default: '' })
  city: string;

  @Column({ type: 'varchar', default: '' })
  state: string;

  @Column({ type: 'varchar', default: '' })
  postalCode: string;

  @Column({ type: 'varchar', default: '' })
  website: string;

  @Column({ type: 'varchar', default: '' })
  vertical: string;

  // ----- The contact a carrier can reach -----

  @Column({ type: 'varchar', default: '' })
  contactName: string;

  @Column({ type: 'varchar', default: '' })
  contactEmail: string;

  @Column({ type: 'varchar', default: '' })
  contactPhone: string;

  // ----- The campaign: what is being sent, and how consent was obtained -----

  @Column({ type: 'text', default: '' })
  useCase: string;

  /** Two real examples. Invented ones are a common cause of rejection. */
  @Column({ type: 'text', default: '' })
  sampleMessage1: string;

  @Column({ type: 'text', default: '' })
  sampleMessage2: string;

  /**
   * How recipients agreed to be texted, in their own words. Ours was rejected
   * for claiming verbal consent with nothing to show for it, so this asks for
   * the evidence rather than the assertion.
   */
  @Column({ type: 'text', default: '' })
  optInDescription: string;

  /** Where the consent is collected — the page carriers will open. */
  @Column({ type: 'varchar', default: '' })
  optInUrl: string;

  @Column({ type: 'int', default: 0 })
  estimatedDailyMessages: number;

  // ----- Progress -----

  @Index()
  @Column({ type: 'varchar', default: 'draft' })
  status: RegistrationStatus;

  /** Why the operator or the carrier turned it back, shown to the customer. */
  @Column({ type: 'text', nullable: true })
  reviewNote: string | null;

  /** Identifiers from the registry, once filed. */
  @Column({ type: 'varchar', nullable: true })
  brandId: string | null;

  @Column({ type: 'varchar', nullable: true })
  campaignId: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  submittedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
