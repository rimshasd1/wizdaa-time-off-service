import { Module } from '@nestjs/common';
import { InternalController } from './internal.controller';
import { InternalService } from './internal.service';
import { BalancesModule } from '../balances/balances.module';
import { WorkersModule } from '../workers/workers.module';

@Module({
  imports: [BalancesModule, WorkersModule],
  controllers: [InternalController],
  providers: [InternalService],
})
export class InternalModule {}
