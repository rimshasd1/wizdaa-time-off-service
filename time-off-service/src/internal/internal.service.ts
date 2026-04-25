import { Injectable, Logger } from '@nestjs/common';
import { BalancesService } from '../balances/balances.service';
import { WorkersService } from '../workers/workers.service';

@Injectable()
export class InternalService {
  private readonly logger = new Logger(InternalService.name);

  constructor(
    private readonly balancesService: BalancesService,
    private readonly workersService: WorkersService,
  ) {}

  async processBatch(
    records: Array<{
      employeeId: string;
      locationId: string;
      leaveType: string;
      totalDays: number;
      syncedAt: string;
    }>,
  ): Promise<{ processed: number; discarded: number }> {
    let processed = 0;
    let discarded = 0;

    for (const record of records) {
      const snapshot = await this.balancesService.upsertSnapshot(record);

      // upsertSnapshot returns the existing (newer) snapshot when it discards a stale record.
      // A returned syncedAt strictly newer than what we sent means our record was discarded.
      if (snapshot.syncedAt > record.syncedAt) {
        discarded++;
        continue;
      }

      processed++;

      // Run settlement pass asynchronously
      this.workersService
        .runSettlementPass(
          record.employeeId,
          record.locationId,
          record.leaveType,
          record.totalDays,
        )
        .catch((err) => this.logger.warn(`Settlement pass failed: ${err.message}`));
    }

    return { processed, discarded };
  }
}
