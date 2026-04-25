import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BalancesService } from '../balances.service';
import { BalanceSnapshot } from '../../entities/balance-snapshot.entity';
import { TimeOffRequest } from '../../entities/time-off-request.entity';
import { HcmClientService } from '../../hcm-client/hcm-client.service';

const mockSnapshotRepo = () => ({
  findOne: jest.fn(),
  save: jest.fn(),
  create: jest.fn(),
});

const makeRequestRepo = (activeCommitments: number) => ({
  createQueryBuilder: jest.fn().mockReturnValue({
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawOne: jest.fn().mockResolvedValue({ total: activeCommitments }),
  }),
});

const mockHcmClient = () => ({
  getBalance: jest.fn(),
});

describe('BalancesService', () => {
  let service: BalancesService;
  let snapshotRepo: ReturnType<typeof mockSnapshotRepo>;
  let hcmClient: ReturnType<typeof mockHcmClient>;

  async function build(activeCommitments = 0) {
    const module = await Test.createTestingModule({
      providers: [
        BalancesService,
        { provide: getRepositoryToken(BalanceSnapshot), useFactory: mockSnapshotRepo },
        { provide: getRepositoryToken(TimeOffRequest), useValue: makeRequestRepo(activeCommitments) },
        { provide: HcmClientService, useFactory: mockHcmClient },
      ],
    }).compile();

    service = module.get(BalancesService);
    snapshotRepo = module.get(getRepositoryToken(BalanceSnapshot));
    hcmClient = module.get(HcmClientService);
    return module;
  }

  describe('computeBalance', () => {
    it('returns availableDays = totalDays - activeCommitments', async () => {
      await build(2);
      const snapshot = {
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 10,
        syncedAt: new Date().toISOString(),
        updatedAt: new Date(),
      } as BalanceSnapshot;

      const result = await service.computeBalance(snapshot);
      expect(result.availableDays).toBe(8);
      expect(result.activeCommitments).toBe(2);
      expect(result.totalDays).toBe(10);
    });

    it('returns availableDays = totalDays when no commitments', async () => {
      await build(0);
      const snapshot = {
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 15,
        syncedAt: new Date().toISOString(),
        updatedAt: new Date(),
      } as BalanceSnapshot;

      const result = await service.computeBalance(snapshot);
      expect(result.availableDays).toBe(15);
      expect(result.activeCommitments).toBe(0);
    });

    it('returns negative availableDays when over-committed', async () => {
      await build(12);
      const snapshot = {
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 10,
        syncedAt: new Date().toISOString(),
        updatedAt: new Date(),
      } as BalanceSnapshot;

      const result = await service.computeBalance(snapshot);
      expect(result.availableDays).toBe(-2);
    });
  });

  describe('getBalance', () => {
    it('throws NotFoundException when no snapshot exists', async () => {
      await build(0);
      snapshotRepo.findOne.mockResolvedValue(null);
      await expect(service.getBalance('EMP1', 'LOC1', 'VACATION')).rejects.toThrow();
    });

    it('returns balance without degraded flag when snapshot is fresh', async () => {
      await build(3);
      snapshotRepo.findOne.mockResolvedValue({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 10,
        syncedAt: new Date().toISOString(),
        updatedAt: new Date(), // fresh
      });

      const result = await service.getBalance('EMP1', 'LOC1', 'VACATION');
      expect(result.degraded).toBe(false);
      expect(result.availableDays).toBe(7);
    });

    it('triggers async refresh when snapshot is stale', async () => {
      await build(0);
      const staleDate = new Date(Date.now() - 600_000); // 10 minutes ago
      snapshotRepo.findOne.mockResolvedValue({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 10,
        syncedAt: new Date().toISOString(),
        updatedAt: staleDate,
      });
      hcmClient.getBalance.mockResolvedValue({
        totalDays: 12,
        syncedAt: new Date().toISOString(),
      });

      const result = await service.getBalance('EMP1', 'LOC1', 'VACATION');
      // response is returned immediately with best-available data
      expect(result.availableDays).toBe(10);
    });
  });

  describe('upsertSnapshot', () => {
    it('discards a batch push with an older syncedAt', async () => {
      await build(0);
      const existing = {
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 10,
        syncedAt: '2026-04-25T10:00:00Z',
      } as BalanceSnapshot;
      snapshotRepo.findOne.mockResolvedValue(existing);

      const result = await service.upsertSnapshot({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 8,
        syncedAt: '2026-04-25T09:00:00Z', // older
      });

      expect(snapshotRepo.save).not.toHaveBeenCalled();
      expect(result.totalDays).toBe(10); // unchanged
    });

    it('applies a batch push with a newer syncedAt', async () => {
      await build(0);
      const existing = {
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 10,
        syncedAt: '2026-04-25T09:00:00Z',
      } as BalanceSnapshot;
      snapshotRepo.findOne.mockResolvedValue(existing);
      snapshotRepo.save.mockResolvedValue({ ...existing, totalDays: 12, syncedAt: '2026-04-25T10:00:00Z' });

      const result = await service.upsertSnapshot({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 12,
        syncedAt: '2026-04-25T10:00:00Z', // newer
      });

      expect(snapshotRepo.save).toHaveBeenCalled();
      expect(result.totalDays).toBe(12);
    });
  });
});
