import { Controller, Post, Body } from '@nestjs/common';
import { InternalService } from './internal.service';

@Controller('internal')
export class InternalController {
  constructor(private readonly internalService: InternalService) {}

  @Post('hcm/batch')
  processBatch(
    @Body()
    body: Array<{
      employeeId: string;
      locationId: string;
      leaveType: string;
      totalDays: number;
      syncedAt: string;
    }>,
  ) {
    return this.internalService.processBatch(body);
  }
}
