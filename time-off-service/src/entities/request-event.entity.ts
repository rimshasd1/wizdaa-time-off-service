import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

export enum EventType {
  SUBMITTED = 'SUBMITTED',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
  HCM_CONFIRMED = 'HCM_CONFIRMED',
  HCM_FAILED = 'HCM_FAILED',
  SETTLED = 'SETTLED',
  HCM_INVALIDATED = 'HCM_INVALIDATED',
}

@Entity('request_events')
export class RequestEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  @Index()
  requestId: string;

  @Column()
  eventType: EventType;

  @Column({ type: 'simple-json', nullable: true })
  payload: Record<string, unknown>;

  @CreateDateColumn()
  createdAt: Date;
}
