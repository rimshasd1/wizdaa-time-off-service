import { Test } from '@nestjs/testing';
import { InternalService } from '../internal.service';
import { BalancesService } from '../../balances/balances.service';
import { WorkersService } from '../../workers/workers.service';

const mockBalancesService = () => ({
  upsertSnapshot: jest.fn(),
});

const mockWorkersService = () => ({
  runSettlementPass: jest.fn().mockResolvedValue(undefined),
});

describe('InternalService', () => {
  let service: InternalService;
  let balancesService: ReturnType<typeof mockBalancesService>;
  let workersService: ReturnType<typeof mockWorkersService>;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        InternalService,
        { provide: BalancesService, useFactory: mockBalancesService },
        { provide: WorkersService, useFactory: mockWorkersService },
      ],
    }).compile();

    service = module.get(InternalService);
    balancesService = module.get(BalancesService);
    workersService = module.get(WorkersService);
  });

  describe('processBatch', () => {
    it('calls upsertSnapshot for each record', async () => {
      balancesService.upsertSnapshot.mockResolvedValue({
        syncedAt: '2026-04-25T10:00:00Z',
      });

      await service.processBatch([
        { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 10, syncedAt: '2026-04-25T10:00:00Z' },
        { employeeId: 'EMP2', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 5, syncedAt: '2026-04-25T10:00:00Z' },
      ]);

      expect(balancesService.upsertSnapshot).toHaveBeenCalledTimes(2);
    });

    it('runs settlement pass for each processed record', async () => {
      balancesService.upsertSnapshot.mockResolvedValue({
        syncedAt: '2026-04-25T10:00:00Z',
      });

      await service.processBatch([
        { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 10, syncedAt: '2026-04-25T10:00:00Z' },
      ]);

      await new Promise((r) => setTimeout(r, 50));
      expect(workersService.runSettlementPass).toHaveBeenCalledWith('EMP1', 'LOC1', 'VACATION', 10);
    });

    it('discards stale records (syncedAt older than snapshot)', async () => {
      // upsertSnapshot returns snapshot with newer syncedAt (record was discarded)
      balancesService.upsertSnapshot.mockResolvedValue({
        syncedAt: '2026-04-25T11:00:00Z',
      });

      const result = await service.processBatch([
        { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 8, syncedAt: '2026-04-25T09:00:00Z' },
      ]);

      expect(result.discarded).toBe(1);
      expect(result.processed).toBe(0);
    });

    it('returns correct processed/discarded counts for a mixed batch', async () => {
      balancesService.upsertSnapshot
        .mockResolvedValueOnce({ syncedAt: '2026-04-25T10:00:00Z' }) // matches — processed
        .mockResolvedValueOnce({ syncedAt: '2026-04-25T11:00:00Z' }); // newer — discarded

      const result = await service.processBatch([
        { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 10, syncedAt: '2026-04-25T10:00:00Z' },
        { employeeId: 'EMP2', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 5, syncedAt: '2026-04-25T09:00:00Z' },
      ]);

      expect(result.processed).toBe(1);
      expect(result.discarded).toBe(1);
    });

    it('returns zero counts for empty batch', async () => {
      const result = await service.processBatch([]);
      expect(result.processed).toBe(0);
      expect(result.discarded).toBe(0);
      expect(balancesService.upsertSnapshot).not.toHaveBeenCalled();
    });
  });
});
