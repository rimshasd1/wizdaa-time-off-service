import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { RequestsService } from '../requests.service';
import { TimeOffRequest, RequestStatus, HcmSyncStatus, SettlementStatus } from '../../entities/time-off-request.entity';
import { RequestEvent, EventType } from '../../entities/request-event.entity';
import { BalancesService } from '../../balances/balances.service';
import { DataSource } from 'typeorm';

const makeTransactionManager = (availableDays: number) => ({
  findOne: jest.fn().mockResolvedValue({
    employeeId: 'EMP1',
    locationId: 'LOC1',
    leaveType: 'VACATION',
    totalDays: 10,
    syncedAt: new Date().toISOString(),
  }),
  query: jest.fn().mockResolvedValue([{ active_commitments: 10 - availableDays }]),
  create: jest.fn().mockImplementation((_, data) => data),
  save: jest.fn().mockImplementation((_, entity) => Promise.resolve({ id: 'req-123', ...entity })),
  update: jest.fn().mockResolvedValue({}),
});

const makeDataSource = (txManager: any) => ({
  transaction: jest.fn().mockImplementation(async (isolationOrCb: any, cb?: any) => {
    const actualCb = typeof isolationOrCb === 'function' ? isolationOrCb : cb;
    return actualCb(txManager);
  }),
});

const mockRequestRepo = () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  createQueryBuilder: jest.fn(),
});

const mockEventRepo = () => ({
  find: jest.fn(),
});

const mockBalancesService = () => ({
  computeBalanceForSnapshot: jest.fn(),
});

describe('RequestsService — state machine', () => {
  let service: RequestsService;
  let requestRepo: ReturnType<typeof mockRequestRepo>;
  let balancesService: ReturnType<typeof mockBalancesService>;

  const buildRequest = (overrides: Partial<TimeOffRequest> = {}): TimeOffRequest =>
    ({
      id: 'req-123',
      employeeId: 'EMP1',
      locationId: 'LOC1',
      leaveType: 'VACATION',
      startDate: '2026-05-01',
      endDate: '2026-05-03',
      daysRequested: 3,
      status: RequestStatus.PENDING,
      hcmSyncStatus: HcmSyncStatus.NOT_REQUIRED,
      settlementStatus: SettlementStatus.ACTIVE,
      idempotencyKey: 'idem-1',
      hcmInvalidated: false,
      atRisk: false,
      ...overrides,
    } as TimeOffRequest);

  async function buildModule(availableDays = 7) {
    const txManager = makeTransactionManager(availableDays);
    const dataSource = makeDataSource(txManager);
    balancesService = mockBalancesService();
    balancesService.computeBalanceForSnapshot.mockResolvedValue({ availableDays, snapshot: {} });

    const module = await Test.createTestingModule({
      providers: [
        RequestsService,
        { provide: getRepositoryToken(TimeOffRequest), useFactory: mockRequestRepo },
        { provide: getRepositoryToken(RequestEvent), useFactory: mockEventRepo },
        { provide: BalancesService, useValue: balancesService },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get(RequestsService);
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
  }

  describe('create', () => {
    it('returns existing request on duplicate idempotencyKey', async () => {
      await buildModule(7);
      const existing = buildRequest();
      requestRepo.findOne.mockResolvedValue(existing);

      const { request, alreadyExisted } = await service.create({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-03',
        idempotencyKey: 'idem-1',
      });

      expect(alreadyExisted).toBe(true);
      expect(request.id).toBe('req-123');
    });

    it('throws INSUFFICIENT_BALANCE when availableDays < daysRequested', async () => {
      await buildModule(1); // only 1 day available
      requestRepo.findOne.mockResolvedValue(null); // no idempotency match

      await expect(
        service.create({
          employeeId: 'EMP1',
          locationId: 'LOC1',
          leaveType: 'VACATION',
          startDate: '2026-05-01',
          endDate: '2026-05-05', // 5 days
          idempotencyKey: 'idem-new',
        }),
      ).rejects.toThrow(UnprocessableEntityException);
    });

    it('throws VALIDATION_ERROR for invalid dates', async () => {
      await buildModule(7);
      requestRepo.findOne.mockResolvedValue(null);

      await expect(
        service.create({
          employeeId: 'EMP1',
          locationId: 'LOC1',
          leaveType: 'VACATION',
          startDate: '2026-05-05',
          endDate: '2026-05-01', // end before start
          idempotencyKey: 'idem-new',
        }),
      ).rejects.toThrow();
    });
  });

  describe('cancel', () => {
    it('sets status=CANCELLED and settlementStatus=SETTLED', async () => {
      await buildModule();
      const request = buildRequest({ status: RequestStatus.PENDING });
      requestRepo.findOne.mockResolvedValue(request);

      const result = await service.cancel('req-123');
      expect(result.status).toBe(RequestStatus.CANCELLED);
      expect(result.settlementStatus).toBe(SettlementStatus.SETTLED);
    });

    it('throws INVALID_STATE_TRANSITION when cancelling an APPROVED request', async () => {
      await buildModule();
      requestRepo.findOne.mockResolvedValue(buildRequest({ status: RequestStatus.APPROVED }));

      await expect(service.cancel('req-123')).rejects.toThrow(ConflictException);
    });
  });

  describe('approve', () => {
    it('sets status=APPROVED and hcmSyncStatus=PENDING_WRITE', async () => {
      await buildModule(7);
      const request = buildRequest({ status: RequestStatus.PENDING });
      requestRepo.findOne.mockResolvedValue(request);

      const result = await service.approve('req-123', 'MGR1');
      expect(result.status).toBe(RequestStatus.APPROVED);
      expect(result.hcmSyncStatus).toBe(HcmSyncStatus.PENDING_WRITE);
      expect(result.settlementStatus).toBe(SettlementStatus.ACTIVE);
    });

    it('throws BALANCE_CHANGED when available < requested at approval time', async () => {
      await buildModule(1); // only 1 day available, request is 3
      requestRepo.findOne.mockResolvedValue(buildRequest({ status: RequestStatus.PENDING, daysRequested: 3 }));

      await expect(service.approve('req-123', 'MGR1')).rejects.toThrow(ConflictException);
    });

    it('throws INVALID_STATE_TRANSITION when approving a CANCELLED request', async () => {
      await buildModule(10);
      requestRepo.findOne.mockResolvedValue(buildRequest({ status: RequestStatus.CANCELLED }));

      await expect(service.approve('req-123', 'MGR1')).rejects.toThrow(ConflictException);
    });
  });

  describe('reject', () => {
    it('sets status=REJECTED and settlementStatus=SETTLED', async () => {
      await buildModule();
      requestRepo.findOne.mockResolvedValue(buildRequest({ status: RequestStatus.PENDING }));

      const result = await service.reject('req-123', 'MGR1', 'Not approved');
      expect(result.status).toBe(RequestStatus.REJECTED);
      expect(result.settlementStatus).toBe(SettlementStatus.SETTLED);
      expect(result.rejectionReason).toBe('Not approved');
    });
  });

  describe('findById', () => {
    it('throws NotFoundException for unknown id', async () => {
      await buildModule();
      requestRepo.findOne.mockResolvedValue(null);
      await expect(service.findById('unknown')).rejects.toThrow(NotFoundException);
    });
  });
});
