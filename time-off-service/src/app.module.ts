import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { ConfigModule } from '@nestjs/config';
import { BalanceSnapshot } from './entities/balance-snapshot.entity';
import { TimeOffRequest } from './entities/time-off-request.entity';
import { RequestEvent } from './entities/request-event.entity';
import { BalancesModule } from './balances/balances.module';
import { RequestsModule } from './requests/requests.module';
import { InternalModule } from './internal/internal.module';
import { WorkersModule } from './workers/workers.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRoot({
      type: 'better-sqlite3',
      database: process.env.DATABASE_URL || './data/timeoff.sqlite',
      entities: [BalanceSnapshot, TimeOffRequest, RequestEvent],
      synchronize: true,
    }),
    BalancesModule,
    RequestsModule,
    InternalModule,
    WorkersModule,
  ],
})
export class AppModule {}
