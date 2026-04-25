import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

export enum RequestStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
}

export enum HcmSyncStatus {
  NOT_REQUIRED = 'NOT_REQUIRED',
  PENDING_WRITE = 'PENDING_WRITE',
  CONFIRMED = 'CONFIRMED',
  FAILED = 'FAILED',
}

export enum SettlementStatus {
  ACTIVE = 'ACTIVE',
  SETTLED = 'SETTLED',
}

@Entity('time_off_requests')
export class TimeOffRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  @Index()
  employeeId: string;

  @Column()
  locationId: string;

  @Column()
  leaveType: string;

  @Column()
  startDate: string;

  @Column()
  endDate: string;

  @Column('decimal', { precision: 8, scale: 2 })
  daysRequested: number;

  @Column({ default: RequestStatus.PENDING })
  status: RequestStatus;

  @Column({ default: HcmSyncStatus.NOT_REQUIRED })
  hcmSyncStatus: HcmSyncStatus;

  @Column({ default: SettlementStatus.ACTIVE })
  settlementStatus: SettlementStatus;

  @Column({ nullable: true })
  managerId: string;

  @Column({ nullable: true })
  rejectionReason: string;

  @Column({ nullable: true })
  hcmConfirmationId: string;

  @Column({ nullable: true })
  hcmIdempotencyKey: string;

  @Column({ unique: true })
  idempotencyKey: string;

  @Column({ default: false })
  hcmInvalidated: boolean;

  @Column({ default: false })
  atRisk: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
