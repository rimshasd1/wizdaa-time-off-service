import { Test } from '@nestjs/testing';
import { HcmClientService } from '../hcm-client.service';
import axios from 'axios';

jest.mock('axios', () => {
  const mockAxios = {
    create: jest.fn().mockReturnThis(),
    get: jest.fn(),
    post: jest.fn(),
  };
  return { default: mockAxios, ...mockAxios };
});

describe('HcmClientService', () => {
  let service: HcmClientService;
  let mockAxiosInstance: any;

  beforeEach(async () => {
    process.env.HCM_RETRY_ATTEMPTS = '3';
    process.env.HCM_RETRY_BACKOFF_MS = '1';

    const module = await Test.createTestingModule({
      providers: [HcmClientService],
    }).compile();

    service = module.get(HcmClientService);
    mockAxiosInstance = (axios as any).create();
  });

  afterEach(() => jest.clearAllMocks());

  describe('getBalance', () => {
    it('returns balance from HCM', async () => {
      const balance = { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 10, syncedAt: '2026-04-25T00:00:00Z' };
      mockAxiosInstance.get.mockResolvedValueOnce({ data: balance });

      const result = await service.getBalance('EMP1', 'LOC1', 'VACATION');
      expect(result).toEqual(balance);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/hcm/balance/EMP1/LOC1/VACATION');
    });

    it('retries on failure and succeeds on second attempt', async () => {
      const balance = { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 10, syncedAt: '2026-04-25T00:00:00Z' };
      mockAxiosInstance.get
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ data: balance });

      const result = await service.getBalance('EMP1', 'LOC1', 'VACATION');
      expect(result).toEqual(balance);
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(2);
    });

    it('throws after exhausting all retries', async () => {
      mockAxiosInstance.get.mockRejectedValue(new Error('HCM down'));
      await expect(service.getBalance('EMP1', 'LOC1', 'VACATION')).rejects.toThrow('HCM down');
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(3);
    });
  });

  describe('deduct', () => {
    it('calls POST /hcm/balance/deduct with payload', async () => {
      const payload = { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', daysToDeduct: 3, hcmIdempotencyKey: 'key-1' };
      mockAxiosInstance.post.mockResolvedValueOnce({ data: { confirmationId: 'cnf-1' } });

      const result = await service.deduct(payload);
      expect(result.confirmationId).toBe('cnf-1');
      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/hcm/balance/deduct', payload);
    });

    it('sends the same idempotency key on each retry', async () => {
      const payload = { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', daysToDeduct: 3, hcmIdempotencyKey: 'key-abc' };
      mockAxiosInstance.post
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ data: { confirmationId: 'cnf-2' } });

      await service.deduct(payload);
      expect(mockAxiosInstance.post.mock.calls[0][1].hcmIdempotencyKey).toBe('key-abc');
      expect(mockAxiosInstance.post.mock.calls[1][1].hcmIdempotencyKey).toBe('key-abc');
    });

    it('throws after all retries fail', async () => {
      mockAxiosInstance.post.mockRejectedValue(new Error('HCM error'));
      await expect(service.deduct({
        employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
        daysToDeduct: 3, hcmIdempotencyKey: 'key-fail',
      })).rejects.toThrow('HCM error');
    });
  });

  describe('getBatch', () => {
    it('returns all balances', async () => {
      const batch = [
        { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION', totalDays: 10, syncedAt: '2026-04-25T00:00:00Z' },
      ];
      mockAxiosInstance.get.mockResolvedValueOnce({ data: batch });

      const result = await service.getBatch();
      expect(result).toEqual(batch);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/hcm/balances/batch');
    });
  });

  describe('checkDeductionByIdempotencyKey', () => {
    it('returns confirmation when HCM has record', async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({ data: { confirmationId: 'existing-cnf' } });
      const result = await service.checkDeductionByIdempotencyKey('key-1');
      expect(result?.confirmationId).toBe('existing-cnf');
    });

    it('returns null when HCM has no record (request throws)', async () => {
      mockAxiosInstance.post.mockRejectedValueOnce(new Error('not found'));
      const result = await service.checkDeductionByIdempotencyKey('key-missing');
      expect(result).toBeNull();
    });
  });
});
