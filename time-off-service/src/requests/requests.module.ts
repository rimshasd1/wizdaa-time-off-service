import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RequestsController } from './requests.controller';
import { RequestsService } from './requests.service';
import { TimeOffRequest } from '../entities/time-off-request.entity';
import { RequestEvent } from '../entities/request-event.entity';
import { BalancesModule } from '../balances/balances.module';
import { WorkersModule } from '../workers/workers.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([TimeOffRequest, RequestEvent]),
    BalancesModule,
    WorkersModule,
  ],
  controllers: [RequestsController],
  providers: [RequestsService],
  exports: [RequestsService],
})
export class RequestsModule {}
