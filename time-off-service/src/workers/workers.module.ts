import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WorkersService } from './workers.service';
import { TimeOffRequest } from '../entities/time-off-request.entity';
import { BalanceSnapshot } from '../entities/balance-snapshot.entity';
import { HcmClientModule } from '../hcm-client/hcm-client.module';
import { BalancesModule } from '../balances/balances.module';
import { RequestsModule } from '../requests/requests.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([TimeOffRequest, BalanceSnapshot]),
    HcmClientModule,
    BalancesModule,
    forwardRef(() => RequestsModule),
  ],
  providers: [WorkersService],
  exports: [WorkersService],
})
export class WorkersModule {}
