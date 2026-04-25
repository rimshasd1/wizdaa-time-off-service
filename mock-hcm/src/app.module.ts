import { Module } from '@nestjs/common';
import { HcmModule } from './hcm/hcm.module';

@Module({
  imports: [HcmModule],
})
export class AppModule {}
