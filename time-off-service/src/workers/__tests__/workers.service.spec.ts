import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { WorkersService } from '../workers.service';
import { HcmClientService } from '../../hcm-client/hcm-client.service';
import { RequestsService } from '../../requests/requests.service';
import { BalancesService } from '../../balances/balances.service';
import { TimeOffRequest, RequestStatus, HcmSyncStatus, SettlementStatus } from '../../entities/time-off-request.entity';
import { BalanceSnapshot } from '../../entities/balance-snapshot.entity';

const mockHcmClient = () => ({
  getBalance: jest.fn(),
  deduct: jest.fn(),
  getBatch: jest.fn(),
  checkDeductionByIdempotencyKey: jest.fn(),
});

const mockRequestsService = () => ({
  markHcmConfirmed: jest.fn(),
  markHcmFailed: jest.fn(),
  markHcmInvalidated: jest.fn(),
  settleRequest: jest.fn(),
});

const mockBalancesService = () => ({
  upsertSnapshot: jest.fn(),
  computeBalance: jest.fn(),
});

const mockRequestRepo = () => ({
  find: jest.fn(),
  createQueryBuilder: jest.fn().mockReturnValue({
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({}),
  }),
});

const mockSnapshotRepo = () => ({
  findOne: jest.fn(),
});

const buildRequest = (overrides = {}): TimeOffRequest =>
  ({
    id: 'req-1',
    employeeId: 'EMP1',
    locationId: 'LOC1',
    leaveType: 'VACATION',
    daysRequested: 3,
    hcmIdempotencyKey: 'idem-key-1',
    status: RequestStatus.APPROVED,
    hcmSyncStatus: HcmSyncStatus.PENDING_WRITE,
    settlementStatus: SettlementStatus.ACTIVE,
    ...overrides,
  } as TimeOffRequest);

describe('WorkersService', () => {
  let service: WorkersService;
  let hcmClient: ReturnType<typeof mockHcmClient>;
  let requestsService: ReturnType<typeof mockRequestsService>;
  let balancesService: ReturnType<typeof mockBalancesService>;
  let requestRepo: ReturnType<typeof mockRequestRepo>;
  let snapshotRepo: ReturnType<typeof mockSnapshotRepo>;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        WorkersService,
        { provide: HcmClientService, useFactory: mockHcmClient },
        { provide: RequestsService, useFactory: mockRequestsService },
        { provide: BalancesService, useFactory: mockBalancesService },
        { provide: getRepositoryToken(TimeOffRequest), useFactory: mockRequestRepo },
        { provide: getRepositoryToken(BalanceSnapshot), useFactory: mockSnapshotRepo },
      ],
    }).compile();

    service = module.get(WorkersService);
    hcmClient = module.get(HcmClientService);
    requestsService = module.get(RequestsService);
    balancesService = module.get(BalancesService);
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    snapshotRepo = module.get(getRepositoryToken(BalanceSnapshot));
  });

  describe('validateSubmissionAsync', () => {
    it('marks HCM_INVALIDATED when HCM balance < daysRequested', async () => {
      hcmClient.getBalance.mockResolvedValue({ totalDays: 2, syncedAt: new Date().toISOString() });
      balancesService.upsertSnapshot.mockResolvedValue({});

      await service.validateSubmissionAsync(buildRequest({ daysRequested: 3 }));

      expect(requestsService.markHcmInvalidated).toHaveBeenCalledWith('req-1');
    });

    it('does not invalidate when HCM balance is sufficient', async () => {
      hcmClient.getBalance.mockResolvedValue({ totalDays: 10, syncedAt: new Date().toISOString() });
      balancesService.upsertSnapshot.mockResolvedValue({});

      await service.validateSubmissionAsync(buildRequest({ daysRequested: 3 }));

      expect(requestsService.markHcmInvalidated).not.toHaveBeenCalled();
    });

    it('does not throw when HCM is unreachable', async () => {
      hcmClient.getBalance.mockRejectedValue(new Error('HCM down'));
      await expect(service.validateSubmissionAsync(buildRequest())).resolves.toBeUndefined();
    });
  });

  describe('writeDeductionAsync', () => {
    it('marks CONFIRMED on successful HCM deduction', async () => {
      hcmClient.deduct.mockResolvedValue({ confirmationId: 'cnf-1' });

      await service.writeDeductionAsync(buildRequest());

      expect(requestsService.markHcmConfirmed).toHaveBeenCalledWith('req-1', 'cnf-1');
      expect(requestsService.markHcmFailed).not.toHaveBeenCalled();
    });

    it('marks FAILED after all retries exhausted', async () => {
      hcmClient.deduct.mockRejectedValue(new Error('HCM error'));
      process.env.HCM_RETRY_ATTEMPTS = '2';
      process.env.HCM_RETRY_BACKOFF_MS = '1';

      await service.writeDeductionAsync(buildRequest());

      expect(requestsService.markHcmFailed).toHaveBeenCalledWith('req-1');
    });

    it('sends the hcmIdempotencyKey on each retry', async () => {
      hcmClient.deduct
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ confirmationId: 'cnf-2' });
      process.env.HCM_RETRY_BACKOFF_MS = '1';

      await service.writeDeductionAsync(buildRequest({ hcmIdempotencyKey: 'key-abc' }));

      expect(hcmClient.deduct).toHaveBeenCalledTimes(2);
      expect(hcmClient.deduct.mock.calls[0][0].hcmIdempotencyKey).toBe('key-abc');
      expect(hcmClient.deduct.mock.calls[1][0].hcmIdempotencyKey).toBe('key-abc');
    });
  });

  describe('reconcile', () => {
    it('calls upsertSnapshot for each HCM record', async () => {
      hcmClient.getBatch.mockResolvedValue([
        { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 10, syncedAt: new Date().toISOString() },
        { employeeId: 'EMP2', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 5, syncedAt: new Date().toISOString() },
      ]);
      balancesService.upsertSnapshot.mockResolvedValue({});

      await service.reconcile();

      expect(balancesService.upsertSnapshot).toHaveBeenCalledTimes(2);
    });

    it('does not throw when HCM is unreachable', async () => {
      hcmClient.getBatch.mockRejectedValue(new Error('network error'));
      await expect(service.reconcile()).resolves.toBeUndefined();
    });
  });

  describe('recover', () => {
    it('confirms a deduction already processed by HCM', async () => {
      const stuckRequest = buildRequest({ updatedAt: new Date(0) } as any);
      requestRepo.find.mockResolvedValue([stuckRequest]);
      hcmClient.checkDeductionByIdempotencyKey.mockResolvedValue({ confirmationId: 'existing-cnf' });

      await service.recover();

      expect(requestsService.markHcmConfirmed).toHaveBeenCalledWith('req-1', 'existing-cnf');
    });

    it('retries write when HCM has no record of the deduction', async () => {
      const stuckRequest = buildRequest({ updatedAt: new Date(0) } as any);
      requestRepo.find.mockResolvedValue([stuckRequest]);
      hcmClient.checkDeductionByIdempotencyKey.mockResolvedValue(null);
      hcmClient.deduct.mockResolvedValue({ confirmationId: 'new-cnf' });

      await service.recover();

      expect(hcmClient.deduct).toHaveBeenCalled();
      expect(requestsService.markHcmConfirmed).toHaveBeenCalledWith('req-1', 'new-cnf');
    });
  });
});
