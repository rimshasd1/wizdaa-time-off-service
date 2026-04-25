import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BalanceSnapshot } from '../entities/balance-snapshot.entity';
import { TimeOffRequest } from '../entities/time-off-request.entity';
import { HcmClientService } from '../hcm-client/hcm-client.service';

export interface BalanceResult {
  employeeId: string;
  locationId: string;
  leaveType: string;
  totalDays: number;
  activeCommitments: number;
  availableDays: number;
  syncedAt: string;
  degraded: boolean;
}

@Injectable()
export class BalancesService {
  private readonly stalenessThresholdMs: number;

  constructor(
    @InjectRepository(BalanceSnapshot)
    private readonly snapshotRepo: Repository<BalanceSnapshot>,
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    private readonly hcmClient: HcmClientService,
  ) {
    this.stalenessThresholdMs =
      Number(process.env.SYNC_STALENESS_THRESHOLD_MS) || 300_000;
  }

  async getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<BalanceResult> {
    const snapshot = await this.snapshotRepo.findOne({
      where: { employeeId, locationId, leaveType },
    });

    if (!snapshot) {
      throw new NotFoundException(
        `No balance record found for ${employeeId}/${locationId}/${leaveType}`,
      );
    }

    const isStale =
      new Date(snapshot.updatedAt).getTime() <
      Date.now() - this.stalenessThresholdMs;

    if (isStale) {
      // async refresh — do not await
      this.refreshSnapshot(employeeId, locationId, leaveType).catch(() => {});
    }

    return this.computeBalance(snapshot, isStale);
  }

  async computeBalance(
    snapshot: BalanceSnapshot,
    degraded = false,
  ): Promise<BalanceResult> {
    const activeCommitments = await this.getActiveCommitments(
      snapshot.employeeId,
      snapshot.locationId,
      snapshot.leaveType,
      this.requestRepo.createQueryBuilder('r'),
    );

    const totalDays = Number(snapshot.totalDays);
    const availableDays = totalDays - activeCommitments;

    return {
      employeeId: snapshot.employeeId,
      locationId: snapshot.locationId,
      leaveType: snapshot.leaveType,
      totalDays,
      activeCommitments,
      availableDays,
      syncedAt: snapshot.syncedAt,
      degraded,
    };
  }

  async computeBalanceForSnapshot(
    employeeId: string,
    locationId: string,
    leaveType: string,
    manager: any, // EntityManager for use inside transactions
  ): Promise<{ availableDays: number; snapshot: BalanceSnapshot }> {
    const snapshot = await manager.findOne(BalanceSnapshot, {
      where: { employeeId, locationId, leaveType },
    });

    if (!snapshot) {
      throw new NotFoundException(
        `No balance record for ${employeeId}/${locationId}/${leaveType}`,
      );
    }

    const qb = manager.createQueryBuilder(TimeOffRequest, 'r');
    const activeCommitments = await this.getActiveCommitments(
      employeeId,
      locationId,
      leaveType,
      qb,
    );

    const availableDays = Number(snapshot.totalDays) - activeCommitments;
    return { availableDays, snapshot };
  }

  private async getActiveCommitments(
    employeeId: string,
    locationId: string,
    leaveType: string,
    qb: any,
  ): Promise<number> {
    const result = await qb
      .select('COALESCE(SUM(r.daysRequested), 0)', 'total')
      .where('r.employeeId = :employeeId', { employeeId })
      .andWhere('r.locationId = :locationId', { locationId })
      .andWhere('r.leaveType = :leaveType', { leaveType })
      .andWhere('r.status IN (:...statuses)', { statuses: ['PENDING', 'APPROVED'] })
      .andWhere('r.settlementStatus = :ss', { ss: 'ACTIVE' })
      .getRawOne();
    return Number(result?.total ?? 0);
  }

  async upsertSnapshot(data: {
    employeeId: string;
    locationId: string;
    leaveType: string;
    totalDays: number;
    syncedAt: string;
  }): Promise<BalanceSnapshot> {
    const existing = await this.snapshotRepo.findOne({
      where: {
        employeeId: data.employeeId,
        locationId: data.locationId,
        leaveType: data.leaveType,
      },
    });

    if (existing) {
      if (data.syncedAt <= existing.syncedAt) {
        return existing; // discard stale
      }
      existing.totalDays = data.totalDays;
      existing.syncedAt = data.syncedAt;
      return this.snapshotRepo.save(existing);
    }

    return this.snapshotRepo.save(this.snapshotRepo.create(data));
  }

  private async refreshSnapshot(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ) {
    try {
      const hcmBalance = await this.hcmClient.getBalance(employeeId, locationId, leaveType);
      await this.upsertSnapshot(hcmBalance);
    } catch {
      // HCM unavailable — serve stale with degraded flag (already returned)
    }
  }
}
