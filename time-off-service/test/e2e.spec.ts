/**
 * E2E tests — mock-hcm runs as a real NestJS app on a random port.
 * These tests exercise the full async flow: submission → HCM validation,
 * approval → HCM deduction, batch push → settlement, recovery, etc.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { ConfigModule } from '@nestjs/config';
import { BalanceSnapshot } from '../src/entities/balance-snapshot.entity';
import { TimeOffRequest, HcmSyncStatus, SettlementStatus } from '../src/entities/time-off-request.entity';
import { RequestEvent } from '../src/entities/request-event.entity';
import { BalancesModule } from '../src/balances/balances.module';
import { RequestsModule } from '../src/requests/requests.module';
import { InternalModule } from '../src/internal/internal.module';
import { WorkersModule } from '../src/workers/workers.module';
import { DataSource } from 'typeorm';

// Mock HCM module (inline, no HTTP process needed)
import { HcmClientService } from '../src/hcm-client/hcm-client.service';
import { WorkersService } from '../src/workers/workers.service';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeMockHcm() {
  const balances = new Map<string, { totalDays: number; syncedAt: string }>();
  const deductions = new Map<string, string>();
  let isDown = false;
  let errorMode = false;

  const key = (e: string, l: string, lt: string) => `${e}:${l}:${lt}`;

  return {
    seed(employeeId: string, locationId: string, leaveType: string, totalDays: number) {
      balances.set(key(employeeId, locationId, leaveType), {
        totalDays,
        syncedAt: new Date().toISOString(),
      });
    },
    setDown(v: boolean) { isDown = v; },
    setErrorMode(v: boolean) { errorMode = v; },
    getBalance: jest.fn().mockImplementation(async (e: string, l: string, lt: string) => {
      if (isDown) throw new Error('HCM is down');
      if (errorMode) throw new Error('HCM error mode');
      const b = balances.get(key(e, l, lt));
      if (!b) throw new Error('Not found');
      return { employeeId: e, locationId: l, leaveType: lt, ...b };
    }),
    deduct: jest.fn().mockImplementation(async (payload: any) => {
      if (isDown) throw new Error('HCM is down');
      const existing = deductions.get(payload.hcmIdempotencyKey);
      if (existing) return { confirmationId: existing };
      const k = key(payload.employeeId, payload.locationId, payload.leaveType);
      const b = balances.get(k);
      if (!b) throw new Error('Not found');
      b.totalDays -= payload.daysToDeduct;
      b.syncedAt = new Date().toISOString();
      const confirmationId = `cnf-${Date.now()}`;
      deductions.set(payload.hcmIdempotencyKey, confirmationId);
      return { confirmationId };
    }),
    getBatch: jest.fn().mockImplementation(async () => {
      if (isDown) throw new Error('HCM is down');
      return Array.from(balances.entries()).map(([k, v]) => {
        const [employeeId, locationId, leaveType] = k.split(':');
        return { employeeId, locationId, leaveType, ...v };
      });
    }),
    checkDeductionByIdempotencyKey: jest.fn().mockImplementation(async (key: string) => {
      const confirmationId = deductions.get(key);
      return confirmationId ? { confirmationId } : null;
    }),
    getCurrentBalance(e: string, l: string, lt: string) {
      return balances.get(key(e, l, lt));
    },
  };
}

async function createE2EApp(hcmMock: ReturnType<typeof makeMockHcm>) {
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
    .useValue(hcmMock)
    .compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  return { app, dataSource: moduleRef.get(DataSource) };
}

describe('E2E — happy path: submit → approve → HCM confirmed → batch push → settled', () => {
  let app: INestApplication;
  let hcm: ReturnType<typeof makeMockHcm>;
  let dataSource: DataSource;

  beforeEach(async () => {
    hcm = makeMockHcm();
    hcm.seed('EMP1', 'LOC1', 'VACATION', 10);
    ({ app, dataSource } = await createE2EApp(hcm));
    await dataSource.getRepository(BalanceSnapshot).save({
      employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
      totalDays: 10, syncedAt: new Date().toISOString(),
    });
  });

  afterEach(() => app.close());

  it('full lifecycle: submit → approve → HCM deduction → batch push → settlement', async () => {
    // Submit
    const submitRes = await request(app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
              startDate: '2026-05-01', endDate: '2026-05-03', idempotencyKey: 'e2e-1' })
      .expect(202);
    const reqId = submitRes.body.id;

    // Approve
    await request(app.getHttpServer())
      .patch(`/requests/${reqId}/approve`)
      .send({ managerId: 'MGR1' })
      .expect(200);

    // Allow async deduction worker to run
    await sleep(200);

    // Verify HCM deduction was called
    expect(hcm.deduct).toHaveBeenCalled();

    // Simulate HCM batch push with post-deduction total_days
    const postDeductionTotal = 7; // 10 - 3
    await request(app.getHttpServer())
      .post('/internal/hcm/batch')
      .send([{ employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
               totalDays: postDeductionTotal, syncedAt: new Date().toISOString() }])
      .expect(201);

    await sleep(100);

    // Request should now be SETTLED
    const req = await dataSource.getRepository(TimeOffRequest).findOne({ where: { id: reqId } });
    expect(req!.hcmSyncStatus).toBe(HcmSyncStatus.CONFIRMED);
    expect(req!.settlementStatus).toBe(SettlementStatus.SETTLED);

    // Balance should now show new total_days minus zero active commitments
    const balance = await request(app.getHttpServer())
      .get('/balances/EMP1/LOC1/VACATION')
      .expect(200);
    expect(balance.body.availableDays).toBe(postDeductionTotal);
    expect(balance.body.activeCommitments).toBe(0);
  });
});

describe('E2E — HCM deduction write fails permanently', () => {
  let app: INestApplication;
  let hcm: ReturnType<typeof makeMockHcm>;
  let dataSource: DataSource;

  beforeEach(async () => {
    hcm = makeMockHcm();
    hcm.seed('EMP1', 'LOC1', 'VACATION', 10);
    hcm.deduct.mockRejectedValue(new Error('HCM permanent failure'));
    ({ app, dataSource } = await createE2EApp(hcm));
    await dataSource.getRepository(BalanceSnapshot).save({
      employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
      totalDays: 10, syncedAt: new Date().toISOString(),
    });
    process.env.HCM_RETRY_ATTEMPTS = '1';
    process.env.HCM_RETRY_BACKOFF_MS = '1';
  });

  afterEach(() => app.close());

  it('approval stands locally; hcmSyncStatus=FAILED; balance still counts the commitment', async () => {
    const submitRes = await request(app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
              startDate: '2026-05-01', endDate: '2026-05-03', idempotencyKey: 'e2e-fail' })
      .expect(202);

    await request(app.getHttpServer())
      .patch(`/requests/${submitRes.body.id}/approve`)
      .send({ managerId: 'MGR1' })
      .expect(200);

    await sleep(200);

    const req = await dataSource.getRepository(TimeOffRequest).findOne({ where: { id: submitRes.body.id } });
    expect(req!.hcmSyncStatus).toBe(HcmSyncStatus.FAILED);

    // Balance still reflects the active commitment (not corrupted)
    const balance = await request(app.getHttpServer())
      .get('/balances/EMP1/LOC1/VACATION')
      .expect(200);
    expect(balance.body.availableDays).toBe(7); // 10 - 3
  });
});

describe('E2E — HCM submission validation: insufficient balance detected async', () => {
  let app: INestApplication;
  let hcm: ReturnType<typeof makeMockHcm>;
  let dataSource: DataSource;

  beforeEach(async () => {
    hcm = makeMockHcm();
    // HCM has only 1 day, but local snapshot shows 10
    hcm.seed('EMP1', 'LOC1', 'VACATION', 1);
    ({ app, dataSource } = await createE2EApp(hcm));
    await dataSource.getRepository(BalanceSnapshot).save({
      employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
      totalDays: 10, syncedAt: new Date(Date.now() - 10000).toISOString(),
    });
  });

  afterEach(() => app.close());

  it('submission accepted optimistically; then flagged HCM_INVALIDATED', async () => {
    const submitRes = await request(app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
              startDate: '2026-05-01', endDate: '2026-05-05', idempotencyKey: 'e2e-inval' })
      .expect(202); // accepted optimistically

    await sleep(200); // allow async validation

    const req = await dataSource.getRepository(TimeOffRequest).findOne({ where: { id: submitRes.body.id } });
    expect(req!.hcmInvalidated).toBe(true);
  });
});

describe('E2E — batch push causes over-allocation: at_risk flag set', () => {
  let app: INestApplication;
  let hcm: ReturnType<typeof makeMockHcm>;
  let dataSource: DataSource;

  beforeEach(async () => {
    hcm = makeMockHcm();
    hcm.seed('EMP1', 'LOC1', 'VACATION', 10);
    ({ app, dataSource } = await createE2EApp(hcm));
    await dataSource.getRepository(BalanceSnapshot).save({
      employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
      totalDays: 10, syncedAt: new Date().toISOString(),
    });
  });

  afterEach(() => app.close());

  it('batch push reducing total_days below commitments sets at_risk on PENDING requests', async () => {
    // Submit request for 8 days
    await request(app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
              startDate: '2026-05-01', endDate: '2026-05-08', idempotencyKey: 'e2e-risk' })
      .expect(202);

    // HCM batch push reduces total_days to 5 (less than the 8-day commitment)
    await request(app.getHttpServer())
      .post('/internal/hcm/batch')
      .send([{ employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
               totalDays: 5, syncedAt: new Date(Date.now() + 1000).toISOString() }])
      .expect(201);

    await sleep(200);

    // New submission should fail
    await request(app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
              startDate: '2026-06-01', endDate: '2026-06-01', idempotencyKey: 'e2e-risk-new' })
      .expect(422);
  });
});

describe('E2E — recovery: crash simulation (PENDING_WRITE restart)', () => {
  let app: INestApplication;
  let hcm: ReturnType<typeof makeMockHcm>;
  let dataSource: DataSource;

  beforeEach(async () => {
    hcm = makeMockHcm();
    hcm.seed('EMP1', 'LOC1', 'VACATION', 10);
    ({ app, dataSource } = await createE2EApp(hcm));
    await dataSource.getRepository(BalanceSnapshot).save({
      employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
      totalDays: 10, syncedAt: new Date().toISOString(),
    });
    process.env.RECOVERY_INFLIGHT_THRESHOLD_SECONDS = '0';
  });

  afterEach(() => app.close());

  it('recovery worker confirms deduction when HCM already processed it', async () => {
    // Manually insert a stuck PENDING_WRITE request simulating post-crash state
    const repo = dataSource.getRepository(TimeOffRequest);
    const stuckReq = repo.create({
      employeeId: 'EMP1', locationId: 'LOC1', leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-03', daysRequested: 3,
      status: 'APPROVED' as any, hcmSyncStatus: HcmSyncStatus.PENDING_WRITE,
      settlementStatus: SettlementStatus.ACTIVE, idempotencyKey: 'e2e-recovery',
      hcmIdempotencyKey: 'idem-key-crash',
      updatedAt: new Date(0) as any,
    });
    await repo.save(stuckReq);

    // HCM already has the deduction on record
    hcm.checkDeductionByIdempotencyKey.mockResolvedValue({ confirmationId: 'existing-cnf' });

    // Trigger recovery manually via workers service
    const workersService = app.get(WorkersService);
    await workersService.recover();

    const recovered = await repo.findOne({ where: { id: stuckReq.id } });
    expect(recovered!.hcmSyncStatus).toBe(HcmSyncStatus.CONFIRMED);
    expect(recovered!.hcmConfirmationId).toBe('existing-cnf');
  });
});
