import { Injectable, NotFoundException } from '@nestjs/common';

export interface HcmBalance {
  employeeId: string;
  locationId: string;
  leaveType: string;
  totalDays: number;
  syncedAt: string;
}

export interface DeductRequest {
  employeeId: string;
  locationId: string;
  leaveType: string;
  daysToDeduct: number;
  hcmIdempotencyKey: string;
}

interface SimulationState {
  isDown: boolean;
  delayMs: number;
  errorMode: boolean;
}

@Injectable()
export class HcmService {
  private balances = new Map<string, HcmBalance>();
  private processedDeductions = new Map<string, { confirmationId: string }>();
  private simulation: SimulationState = {
    isDown: false,
    delayMs: 0,
    errorMode: false,
  };
  private exampleHrUrl = process.env.EXAMPLEHR_URL || 'http://localhost:3000';

  private key(employeeId: string, locationId: string, leaveType: string) {
    return `${employeeId}:${locationId}:${leaveType}`;
  }

  async applySimulationDelay() {
    if (this.simulation.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.simulation.delayMs));
    }
  }

  isServiceDown() {
    return this.simulation.isDown;
  }

  isErrorMode() {
    return this.simulation.errorMode;
  }

  seed(balance: HcmBalance) {
    const k = this.key(balance.employeeId, balance.locationId, balance.leaveType);
    this.balances.set(k, { ...balance });
  }

  getBalance(employeeId: string, locationId: string, leaveType: string): HcmBalance {
    const k = this.key(employeeId, locationId, leaveType);
    const b = this.balances.get(k);
    if (!b) {
      throw new NotFoundException(`No HCM balance found for ${k}`);
    }
    return { ...b };
  }

  deduct(req: DeductRequest): { confirmationId: string } {
    const existing = this.processedDeductions.get(req.hcmIdempotencyKey);
    if (existing) {
      return existing;
    }

    if (this.simulation.errorMode) {
      throw new Error('HCM error mode: insufficient balance');
    }

    const k = this.key(req.employeeId, req.locationId, req.leaveType);
    const b = this.balances.get(k);
    if (!b) {
      throw new NotFoundException(`No HCM balance found for ${k}`);
    }

    b.totalDays -= req.daysToDeduct;
    b.syncedAt = new Date().toISOString();
    this.balances.set(k, b);

    const confirmationId = `hcm-confirm-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const result = { confirmationId };
    this.processedDeductions.set(req.hcmIdempotencyKey, result);
    return result;
  }

  getAllBalances(): HcmBalance[] {
    return Array.from(this.balances.values()).map((b) => ({ ...b }));
  }

  async simulateAnniversary(
    employeeId: string,
    locationId: string,
    leaveType: string,
    additionalDays: number,
  ) {
    const k = this.key(employeeId, locationId, leaveType);
    let b = this.balances.get(k);
    if (!b) {
      b = {
        employeeId,
        locationId,
        leaveType,
        totalDays: additionalDays,
        syncedAt: new Date().toISOString(),
      };
    } else {
      b = { ...b, totalDays: b.totalDays + additionalDays, syncedAt: new Date().toISOString() };
    }
    this.balances.set(k, b);

    // push batch to ExampleHR
    try {
      const { default: axios } = await import('axios');
      await axios.post(`${this.exampleHrUrl}/internal/hcm/batch`, [
        {
          employeeId: b.employeeId,
          locationId: b.locationId,
          leaveType: b.leaveType,
          totalDays: b.totalDays,
          syncedAt: b.syncedAt,
        },
      ]);
    } catch {
      // best-effort push; ExampleHR can pull via reconciliation
    }

    return b;
  }

  setErrorMode(enabled: boolean) {
    this.simulation.errorMode = enabled;
  }

  setDelay(ms: number) {
    this.simulation.delayMs = ms;
  }

  setDown(down: boolean) {
    this.simulation.isDown = down;
  }
}
