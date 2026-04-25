import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest');
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { ConfigModule } from '@nestjs/config';
import { BalanceSnapshot } from '../src/entities/balance-snapshot.entity';
import { TimeOffRequest } from '../src/entities/time-off-request.entity';
import { RequestEvent } from '../src/entities/request-event.entity';
import { BalancesModule } from '../src/balances/balances.module';
import { RequestsModule } from '../src/requests/requests.module';
import { InternalModule } from '../src/internal/internal.module';
import { WorkersModule } from '../src/workers/workers.module';
import { HcmClientService } from '../src/hcm-client/hcm-client.service';
import { DataSource } from 'typeorm';

// Mock HCM client to avoid real HTTP calls in integration tests
const mockHcmClientProvider = {
  provide: HcmClientService,
  useValue: {
    getBalance: jest.fn().mockResolvedValue({ totalDays: 10, syncedAt: new Date().toISOString() }),
    deduct: jest.fn().mockResolvedValue({ confirmationId: 'mock-cnf' }),
    getBatch: jest.fn().mockResolvedValue([]),
    checkDeductionByIdempotencyKey: jest.fn().mockResolvedValue(null),
  },
};

async function createApp(): Promise<{ app: INestApplication; dataSource: DataSource }> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      ScheduleModule.forRoot(),
      TypeOrmModule.forRoot({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [BalanceSnapshot, TimeOffRequest, RequestEvent],
        synchronize: true,
      }),
      BalancesModule,
      RequestsModule,
      InternalModule,
      WorkersModule,
    ],
  })
    .overrideProvider(HcmClientService)
    .useValue(mockHcmClientProvider.useValue)
    .compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();

  const dataSource = moduleRef.get(DataSource);
  return { app, dataSource };
}

async function seedBalance(
  dataSource: DataSource,
  employeeId = 'EMP1',
  totalDays = 10,
) {
  await dataSource.getRepository(BalanceSnapshot).save({
    employeeId,
    locationId: 'LOC1',
    leaveType: 'VACATION',
    totalDays,
    syncedAt: new Date().toISOString(),
  });
}

describe('Integration — full request lifecycle', () => {
  let app: INestApplication;
  let dataSource: DataSource;

  beforeEach(async () => {
    ({ app, dataSource } = await createApp());
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /balances returns balance from snapshot + ledger', async () => {
    await seedBalance(dataSource);

    const res = await request(app.getHttpServer())
      .get('/balances/EMP1/LOC1/VACATION')
      .expect(200);

    expect(res.body.totalDays).toBe(10);
    expect(res.body.availableDays).toBe(10);
    expect(res.body.activeCommitments).toBe(0);
    expect(res.body.degraded).toBe(false);
  });

  it('GET /balances returns 404 for unknown employee', async () => {
    await request(app.getHttpServer())
      .get('/balances/UNKNOWN/LOC1/VACATION')
      .expect(404);
  });

  it('POST /requests creates a request and reduces available balance', async () => {
    await seedBalance(dataSource);

    const res = await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-03',
        idempotencyKey: 'idem-1',
      })
      .expect(202);

    expect(res.body.status).toBe('PENDING');
    expect(res.body.daysRequested).toBe(3);

    const balance = await request(app.getHttpServer())
      .get('/balances/EMP1/LOC1/VACATION')
      .expect(200);

    expect(balance.body.availableDays).toBe(7);
    expect(balance.body.activeCommitments).toBe(3);
  });

  it('POST /requests returns 422 INSUFFICIENT_BALANCE when days exceed available', async () => {
    await seedBalance(dataSource, 'EMP1', 2);

    await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-05', // 5 days
        idempotencyKey: 'idem-insuf',
      })
      .expect(422);
  });

  it('POST /requests is idempotent: duplicate key returns original with 202', async () => {
    await seedBalance(dataSource);

    const first = await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-01',
        idempotencyKey: 'idem-dup',
      })
      .expect(202);

    const second = await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-01',
        idempotencyKey: 'idem-dup',
      })
      .expect(202);

    expect(second.body.id).toBe(first.body.id);

    // Balance should only be decremented once
    const balance = await request(app.getHttpServer())
      .get('/balances/EMP1/LOC1/VACATION')
      .expect(200);
    expect(balance.body.activeCommitments).toBe(1);
  });

  it('DELETE /requests/:id cancels a PENDING request and frees balance', async () => {
    await seedBalance(dataSource);

    const created = await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-03',
        idempotencyKey: 'idem-cancel',
      })
      .expect(202);

    await request(app.getHttpServer())
      .delete(`/requests/${created.body.id}`)
      .expect(200);

    const balance = await request(app.getHttpServer())
      .get('/balances/EMP1/LOC1/VACATION')
      .expect(200);

    expect(balance.body.availableDays).toBe(10); // fully restored
  });

  it('PATCH /requests/:id/approve sets status=APPROVED', async () => {
    await seedBalance(dataSource);

    const created = await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-03',
        idempotencyKey: 'idem-approve',
      })
      .expect(202);

    const approved = await request(app.getHttpServer())
      .patch(`/requests/${created.body.id}/approve`)
      .send({ managerId: 'MGR1' })
      .expect(200);

    expect(approved.body.status).toBe('APPROVED');
    expect(approved.body.hcmSyncStatus).toBe('PENDING_WRITE');
  });

  it('PATCH /requests/:id/reject sets status=REJECTED and restores balance', async () => {
    await seedBalance(dataSource);

    const created = await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-03',
        idempotencyKey: 'idem-reject',
      })
      .expect(202);

    await request(app.getHttpServer())
      .patch(`/requests/${created.body.id}/reject`)
      .send({ managerId: 'MGR1', rejectionReason: 'Busy period' })
      .expect(200);

    const balance = await request(app.getHttpServer())
      .get('/balances/EMP1/LOC1/VACATION')
      .expect(200);

    expect(balance.body.availableDays).toBe(10); // restored after rejection
  });

  it('POST /internal/hcm/batch discards stale syncedAt', async () => {
    await dataSource.getRepository(BalanceSnapshot).save({
      employeeId: 'EMP1',
      locationId: 'LOC1',
      leaveType: 'VACATION',
      totalDays: 10,
      syncedAt: '2026-04-25T10:00:00Z',
    });

    await request(app.getHttpServer())
      .post('/internal/hcm/batch')
      .send([{
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 5,
        syncedAt: '2026-04-25T09:00:00Z', // older
      }])
      .expect(201);

    const snapshot = await dataSource.getRepository(BalanceSnapshot).findOne({
      where: { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION' },
    });

    expect(Number(snapshot!.totalDays)).toBe(10); // unchanged
  });

  it('POST /internal/hcm/batch applies newer syncedAt', async () => {
    await dataSource.getRepository(BalanceSnapshot).save({
      employeeId: 'EMP1',
      locationId: 'LOC1',
      leaveType: 'VACATION',
      totalDays: 10,
      syncedAt: '2026-04-25T09:00:00Z',
    });

    await request(app.getHttpServer())
      .post('/internal/hcm/batch')
      .send([{
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        totalDays: 15,
        syncedAt: '2026-04-25T10:00:00Z', // newer
      }])
      .expect(201);

    const snapshot = await dataSource.getRepository(BalanceSnapshot).findOne({
      where: { employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION' },
    });

    expect(Number(snapshot!.totalDays)).toBe(15);
  });

  it('concurrent submissions: only one succeeds when balance allows exactly one', async () => {
    await seedBalance(dataSource, 'EMP1', 3); // exactly 3 days

    const [res1, res2] = await Promise.all([
      request(app.getHttpServer())
        .post('/requests')
        .send({
          employeeId: 'EMP1',
          locationId: 'LOC1',
          leaveType: 'VACATION',
          startDate: '2026-05-01',
          endDate: '2026-05-03',
          idempotencyKey: 'concurrent-1',
        }),
      request(app.getHttpServer())
        .post('/requests')
        .send({
          employeeId: 'EMP1',
          locationId: 'LOC1',
          leaveType: 'VACATION',
          startDate: '2026-05-10',
          endDate: '2026-05-12',
          idempotencyKey: 'concurrent-2',
        }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    // One should succeed (202), one should fail (422)
    expect(statuses).toEqual([202, 422]);
  });

  it('GET /requests filters by employeeId and status', async () => {
    await seedBalance(dataSource);

    await request(app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 'EMP1',
        locationId: 'LOC1',
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-01',
        idempotencyKey: 'filter-1',
      });

    const res = await request(app.getHttpServer())
      .get('/requests?employeeId=EMP1&status=PENDING')
      .expect(200);

    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body.every((r: any) => r.employeeId === 'EMP1' && r.status === 'PENDING')).toBe(true);
  });
});
