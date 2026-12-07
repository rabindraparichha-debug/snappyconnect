import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum WebhookEvent {
  CALL_COMPLETED = 'call.completed',
  SMS_RECEIVED = 'sms.received',
  DISPOSITION_SET = 'disposition.set',
  /** Support line: the AI operator picked up a call. */
  SUPPORT_CALL_STARTED = 'support.call.started',
  /** Support line: the AI asked for a person, or ended the call. */
  SUPPORT_CALL_HANDOFF = 'support.call.handoff',
  /** Support line: summary, transcript and any voicemail are ready. */
  SUPPORT_CALL_COMPLETED = 'support.call.completed',
}

@Entity('webhooks')
export class Webhook {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Owning tenant. */
  @Index()
  @Column({ type: 'uuid' })
  tenantId: string;

  @Column({ type: 'varchar', length: 120 })
  name: string;

  @Column({ type: 'varchar', length: 500 })
  url: string;

  @Column({ type: 'simple-array' })
  events: WebhookEvent[];

  /** Encrypted at rest; used to sign the X-SnappyConnect-Signature header. */
  @Column({ type: 'text', nullable: true })
  secret: string | null;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  lastFiredAt: Date | null;

  @Column({ type: 'int', nullable: true })
  lastStatusCode: number | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  lastError: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
