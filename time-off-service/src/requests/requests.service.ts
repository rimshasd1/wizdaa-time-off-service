import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import {
  TimeOffRequest,
  RequestStatus,
  HcmSyncStatus,
  SettlementStatus,
} from '../entities/time-off-request.entity';
import { RequestEvent, EventType } from '../entities/request-event.entity';
import { BalancesService } from '../balances/balances.service';

export interface CreateRequestDto {
  employeeId: string;
  locationId: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  idempotencyKey: string;
}

@Injectable()
export class RequestsService {
  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(RequestEvent)
    private readonly eventRepo: Repository<RequestEvent>,
    private readonly balancesService: BalancesService,
    private readonly dataSource: DataSource,
  ) {}

  async findById(id: string): Promise<TimeOffRequest> {
    const req = await this.requestRepo.findOne({ where: { id } });
    if (!req) throw new NotFoundException({ statusCode: 404, error: 'NOT_FOUND', message: `Request ${id} not found` });
    return req;
  }

  async findMany(filters: { employeeId?: string; status?: string; locationId?: string }) {
    const qb = this.requestRepo.createQueryBuilder('r');
    if (filters.employeeId) qb.andWhere('r.employeeId = :e', { e: filters.employeeId });
    if (filters.locationId) qb.andWhere('r.locationId = :l', { l: filters.locationId });
    if (filters.status) qb.andWhere('r.status = :s', { s: filters.status });
    return qb.getMany();
  }

  async create(dto: CreateRequestDto): Promise<{ request: TimeOffRequest; alreadyExisted: boolean }> {
    // Idempotency check — outside transaction, read-only
    const existing = await this.requestRepo.findOne({
      where: { idempotencyKey: dto.idempotencyKey },
    });
    if (existing) return { request: existing, alreadyExisted: true };

    this.validateDates(dto.startDate, dto.endDate);
    const daysRequested = this.calcDays(dto.startDate, dto.endDate);

    // Serializable transaction for ledger insert + balance check
    return this.dataSource.transaction('SERIALIZABLE', async (manager) => {
      const { availableDays } = await this.balancesService.computeBalanceForSnapshot(
        dto.employeeId,
        dto.locationId,
        dto.leaveType,
        manager,
      );

      if (availableDays < daysRequested) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'INSUFFICIENT_BALANCE',
          message: `Available balance (${availableDays} days) is less than requested (${daysRequested} days)`,
        });
      }

      const request = manager.create(TimeOffRequest, {
        ...dto,
        daysRequested,
        status: RequestStatus.PENDING,
        hcmSyncStatus: HcmSyncStatus.NOT_REQUIRED,
        settlementStatus: SettlementStatus.ACTIVE,
      });
      await manager.save(TimeOffRequest, request);

      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: request.id,
        eventType: EventType.SUBMITTED,
        payload: { daysRequested, employeeId: dto.employeeId },
      }));

      return { request, alreadyExisted: false };
    });
  }

  async cancel(id: string): Promise<TimeOffRequest> {
    const request = await this.findById(id);
    if (request.status !== RequestStatus.PENDING) {
      throw new ConflictException({
        statusCode: 409,
        error: 'INVALID_STATE_TRANSITION',
        message: `Cannot cancel a request in status ${request.status}`,
      });
    }

    return this.dataSource.transaction(async (manager) => {
      request.status = RequestStatus.CANCELLED;
      request.settlementStatus = SettlementStatus.SETTLED;
      await manager.save(TimeOffRequest, request);

      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: request.id,
        eventType: EventType.CANCELLED,
        payload: {},
      }));

      return request;
    });
  }

  async approve(id: string, managerId: string): Promise<TimeOffRequest> {
    const request = await this.findById(id);
    if (request.status !== RequestStatus.PENDING) {
      throw new ConflictException({
        statusCode: 409,
        error: 'INVALID_STATE_TRANSITION',
        message: `Cannot approve a request in status ${request.status}`,
      });
    }

    const hcmIdempotencyKey = uuidv4();

    return this.dataSource.transaction('SERIALIZABLE', async (manager) => {
      const { availableDays } = await this.balancesService.computeBalanceForSnapshot(
        request.employeeId,
        request.locationId,
        request.leaveType,
        manager,
      );

      if (availableDays < Number(request.daysRequested)) {
        throw new ConflictException({
          statusCode: 409,
          error: 'BALANCE_CHANGED',
          message: `Balance changed: available (${availableDays}) is less than requested (${request.daysRequested})`,
        });
      }

      request.status = RequestStatus.APPROVED;
      request.hcmSyncStatus = HcmSyncStatus.PENDING_WRITE;
      request.settlementStatus = SettlementStatus.ACTIVE;
      request.managerId = managerId;
      request.hcmIdempotencyKey = hcmIdempotencyKey;
      await manager.save(TimeOffRequest, request);

      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: request.id,
        eventType: EventType.APPROVED,
        payload: { managerId },
      }));

      return request;
    });
  }

  async reject(id: string, managerId: string, rejectionReason?: string): Promise<TimeOffRequest> {
    const request = await this.findById(id);
    if (request.status !== RequestStatus.PENDING) {
      throw new ConflictException({
        statusCode: 409,
        error: 'INVALID_STATE_TRANSITION',
        message: `Cannot reject a request in status ${request.status}`,
      });
    }

    return this.dataSource.transaction(async (manager) => {
      request.status = RequestStatus.REJECTED;
      request.settlementStatus = SettlementStatus.SETTLED;
      request.managerId = managerId;
      if (rejectionReason) request.rejectionReason = rejectionReason;
      await manager.save(TimeOffRequest, request);

      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: request.id,
        eventType: EventType.REJECTED,
        payload: { managerId, rejectionReason },
      }));

      return request;
    });
  }

  async markHcmConfirmed(id: string, confirmationId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager.update(TimeOffRequest, id, {
        hcmSyncStatus: HcmSyncStatus.CONFIRMED,
        hcmConfirmationId: confirmationId,
      });
      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: id,
        eventType: EventType.HCM_CONFIRMED,
        payload: { confirmationId },
      }));
    });
  }

  async markHcmFailed(id: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager.update(TimeOffRequest, id, {
        hcmSyncStatus: HcmSyncStatus.FAILED,
      });
      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: id,
        eventType: EventType.HCM_FAILED,
        payload: {},
      }));
    });
  }

  async markHcmInvalidated(id: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager.update(TimeOffRequest, id, { hcmInvalidated: true });
      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: id,
        eventType: EventType.HCM_INVALIDATED,
        payload: {},
      }));
    });
  }

  async settleRequest(id: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager.update(TimeOffRequest, id, {
        settlementStatus: SettlementStatus.SETTLED,
      });
      await manager.save(RequestEvent, manager.create(RequestEvent, {
        requestId: id,
        eventType: EventType.SETTLED,
        payload: {},
      }));
    });
  }

  async findPendingWriteRequests(): Promise<TimeOffRequest[]> {
    return this.requestRepo.find({
      where: { hcmSyncStatus: HcmSyncStatus.PENDING_WRITE },
    });
  }

  async findSubmittedNotValidated(): Promise<TimeOffRequest[]> {
    // PENDING requests that haven't been HCM-validated yet (hcmSyncStatus = NOT_REQUIRED means never checked)
    return this.requestRepo.find({
      where: { status: RequestStatus.PENDING, hcmSyncStatus: HcmSyncStatus.NOT_REQUIRED },
    });
  }

  async getEvents(requestId: string): Promise<RequestEvent[]> {
    return this.eventRepo.find({
      where: { requestId },
      order: { createdAt: 'ASC' },
    });
  }

  private validateDates(startDate: string, endDate: string) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BadRequestException({ statusCode: 400, error: 'VALIDATION_ERROR', message: 'Invalid dates' });
    }
    if (end < start) {
      throw new BadRequestException({ statusCode: 400, error: 'VALIDATION_ERROR', message: 'endDate must be >= startDate' });
    }
  }

  private calcDays(startDate: string, endDate: string): number {
    const start = new Date(startDate);
    const end = new Date(endDate);
    return Math.ceil((end.getTime() - start.getTime()) / 86_400_000) + 1;
  }
}
