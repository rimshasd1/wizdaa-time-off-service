import { Injectable, Logger } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';

export interface HcmBalanceResponse {
  employeeId: string;
  locationId: string;
  leaveType: string;
  totalDays: number;
  syncedAt: string;
}

@Injectable()
export class HcmClientService {
  private readonly logger = new Logger(HcmClientService.name);
  private readonly client: AxiosInstance;
  private readonly retryAttempts: number;
  private readonly retryBackoffMs: number;

  constructor() {
    this.client = axios.create({
      baseURL: process.env.HCM_BASE_URL || 'http://localhost:3001',
      timeout: Number(process.env.HCM_TIMEOUT_MS) || 5000,
      headers: { 'x-api-key': process.env.HCM_API_KEY || 'secret' },
    });
    this.retryAttempts = Number(process.env.HCM_RETRY_ATTEMPTS) || 3;
    this.retryBackoffMs = Number(process.env.HCM_RETRY_BACKOFF_MS) || 1000;
  }

  async getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<HcmBalanceResponse> {
    return this.withRetry(() =>
      this.client
        .get<HcmBalanceResponse>(`/hcm/balance/${employeeId}/${locationId}/${leaveType}`)
        .then((r) => r.data),
    );
  }

  async deduct(payload: {
    employeeId: string;
    locationId: string;
    leaveType: string;
    daysToDeduct: number;
    hcmIdempotencyKey: string;
  }): Promise<{ confirmationId: string }> {
    return this.withRetry(() =>
      this.client.post<{ confirmationId: string }>('/hcm/balance/deduct', payload).then((r) => r.data),
    );
  }

  async getBatch(): Promise<HcmBalanceResponse[]> {
    return this.withRetry(() =>
      this.client.get<HcmBalanceResponse[]>('/hcm/balances/batch').then((r) => r.data),
    );
  }

  async checkDeductionByIdempotencyKey(
    hcmIdempotencyKey: string,
  ): Promise<{ confirmationId: string } | null> {
    try {
      // Attempt a zero-deduct with the same idempotency key — HCM returns the original response
      const result = await this.client
        .post<{ confirmationId: string }>('/hcm/balance/deduct', {
          hcmIdempotencyKey,
          daysToDeduct: 0,
          employeeId: '__check__',
          locationId: '__check__',
          leaveType: '__check__',
        })
        .then((r) => r.data);
      return result;
    } catch {
      return null;
    }
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: Error;
    for (let i = 0; i < this.retryAttempts; i++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err as Error;
        if (i < this.retryAttempts - 1) {
          await new Promise((r) => setTimeout(r, this.retryBackoffMs * Math.pow(2, i)));
        }
      }
    }
    this.logger.warn(`HCM call failed after ${this.retryAttempts} attempts: ${lastError!.message}`);
    throw lastError!;
  }
}
