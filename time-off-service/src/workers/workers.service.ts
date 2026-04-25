import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan } from 'typeorm';
import { HcmClientService } from '../hcm-client/hcm-client.service';
import { RequestsService } from '../requests/requests.service';
import { BalancesService } from '../balances/balances.service';
import {
  TimeOffRequest,
  HcmSyncStatus,
  RequestStatus,
  SettlementStatus,
} from '../entities/time-off-request.entity';
import { BalanceSnapshot } from '../entities/balance-snapshot.entity';

@Injectable()
export class WorkersService {
  private readonly logger = new Logger(WorkersService.name);
  private readonly recoveryThresholdSeconds: number;

  constructor(
    private readonly hcmClient: HcmClientService,
    private readonly requestsService: RequestsService,
    private readonly balancesService: BalancesService,
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(BalanceSnapshot)
    private readonly snapshotRepo: Repository<BalanceSnapshot>,
  ) {
    this.recoveryThresholdSeconds =
      Number(process.env.RECOVERY_INFLIGHT_THRESHOLD_SECONDS) || 60;
  }

  // Called immediately after a submission is accepted
  async validateSubmissionAsync(request: TimeOffRequest): Promise<void> {
    try {
      const hcmBalance = await this.hcmClient.getBalance(
        request.employeeId,
        request.locationId,
        request.leaveType,
      );

      const hcmAvailable = hcmBalance.totalDays;
      if (hcmAvailable < Number(request.daysRequested)) {
        await this.requestsService.markHcmInvalidated(request.id);
        this.logger.warn(`Request ${request.id} flagged HCM_INVALIDATED`);
      }
      // also opportunistically refresh snapshot
      await this.balancesService.upsertSnapshot(hcmBalance);
    } catch (err) {
      this.logger.warn(`Async validation failed for ${request.id}: ${(err as Error).message}`);
    }
  }

  // Called immediately after approval
  async writeDeductionAsync(request: TimeOffRequest): Promise<void> {
    const retryAttempts = Number(process.env.HCM_RETRY_ATTEMPTS) || 3;
    const backoffMs = Number(process.env.HCM_RETRY_BACKOFF_MS) || 1000;
    let lastError: Error | undefined;

    for (let i = 0; i < retryAttempts; i++) {
      try {
        const { confirmationId } = await this.hcmClient.deduct({
          employeeId: request.employeeId,
          locationId: request.locationId,
          leaveType: request.leaveType,
          daysToDeduct: Number(request.daysRequested),
          hcmIdempotencyKey: request.hcmIdempotencyKey,
        });

        await this.requestsService.markHcmConfirmed(request.id, confirmationId);
        this.logger.log(`HCM deduction confirmed for request ${request.id}`);
        return;
      } catch (err) {
        lastError = err as Error;
        if (i < retryAttempts - 1) {
          await new Promise((r) => setTimeout(r, backoffMs * Math.pow(2, i)));
        }
      }
    }

    await this.requestsService.markHcmFailed(request.id);
    this.logger.error(
      `HCM deduction FAILED permanently for request ${request.id}: ${lastError?.message}`,
    );
  }

  // Periodic reconciliation: pull full corpus from HCM and update snapshots
  @Cron(process.env.RECONCILIATION_CRON || '0 * * * *')
  async reconcile(): Promise<void> {
    this.logger.log('Reconciliation: starting');
    try {
      const hcmBalances = await this.hcmClient.getBatch();
      for (const b of hcmBalances) {
        await this.balancesService.upsertSnapshot(b);
      }
      this.logger.log(`Reconciliation: processed ${hcmBalances.length} records`);
    } catch (err) {
      this.logger.warn(`Reconciliation failed: ${(err as Error).message}`);
    }
  }

  // Recovery: pick up PENDING_WRITE requests that have been stuck too long
  @Cron(process.env.RECOVERY_JOB_CRON || '*/5 * * * *')
  async recover(): Promise<void> {
    const threshold = new Date(Date.now() - this.recoveryThresholdSeconds * 1000);
    const stuckRequests = await this.requestRepo.find({
      where: {
        hcmSyncStatus: HcmSyncStatus.PENDING_WRITE,
        updatedAt: LessThan(threshold),
      },
    });

    if (stuckRequests.length === 0) return;

    this.logger.log(`Recovery: found ${stuckRequests.length} stuck PENDING_WRITE requests`);

    for (const req of stuckRequests) {
      try {
        // Check if HCM already processed this via the idempotency key
        const existing = await this.hcmClient.checkDeductionByIdempotencyKey(req.hcmIdempotencyKey);
        if (existing?.confirmationId) {
          await this.requestsService.markHcmConfirmed(req.id, existing.confirmationId);
          this.logger.log(`Recovery: confirmed existing HCM deduction for ${req.id}`);
        } else {
          // retry the write
          await this.writeDeductionAsync(req);
        }
      } catch (err) {
        this.logger.warn(`Recovery: failed for ${req.id}: ${(err as Error).message}`);
      }
    }
  }

  // Settlement pass: called after a batch push updates a snapshot
  async runSettlementPass(
    employeeId: string,
    locationId: string,
    leaveType: string,
    newTotalDays: number,
  ): Promise<void> {
    // Find APPROVED+CONFIRMED requests whose deduction is accounted for in the new snapshot
    const confirmed = await this.requestRepo.find({
      where: {
        employeeId,
        locationId,
        leaveType,
        status: RequestStatus.APPROVED,
        hcmSyncStatus: HcmSyncStatus.CONFIRMED,
        settlementStatus: SettlementStatus.ACTIVE,
      },
    });

    let daysAccountedFor = 0;
    for (const req of confirmed) {
      daysAccountedFor += Number(req.daysRequested);
    }

    const snapshot = await this.snapshotRepo.findOne({
      where: { employeeId, locationId, leaveType },
    });
    if (!snapshot) return;

    // If the new total_days reflects the deductions we know about, settle them
    const priorTotal = Number(snapshot.totalDays) + daysAccountedFor; // approximate pre-deduction value
    if (newTotalDays <= priorTotal) {
      for (const req of confirmed) {
        await this.requestsService.settleRequest(req.id);
        this.logger.log(`Settled request ${req.id}`);
      }
    }

    // Flag at-risk PENDING requests if new total creates negative available
    await this.flagAtRiskRequests(employeeId, locationId, leaveType);
  }

  private async flagAtRiskRequests(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<void> {
    const snapshot = await this.snapshotRepo.findOne({
      where: { employeeId, locationId, leaveType },
    });
    if (!snapshot) return;

    const balance = await this.balancesService.computeBalance(snapshot);
    if (balance.availableDays < 0) {
      await this.requestRepo
        .createQueryBuilder()
        .update()
        .set({ atRisk: true })
        .where('employeeId = :e AND locationId = :l AND leaveType = :lt AND status = :s', {
          e: employeeId,
          l: locationId,
          lt: leaveType,
          s: RequestStatus.PENDING,
        })
        .execute();
      this.logger.warn(
        `At-risk flag set for ${employeeId}/${locationId}/${leaveType} (availableDays=${balance.availableDays})`,
      );
    }
  }
}
