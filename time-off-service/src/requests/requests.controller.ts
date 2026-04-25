import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { RequestsService } from './requests.service';
import type { CreateRequestDto } from './requests.service';
import { WorkersService } from '../workers/workers.service';

@Controller()
export class RequestsController {
  constructor(
    private readonly requestsService: RequestsService,
    private readonly workersService: WorkersService,
  ) {}

  @Get('requests')
  findMany(
    @Query('employeeId') employeeId?: string,
    @Query('locationId') locationId?: string,
    @Query('status') status?: string,
  ) {
    return this.requestsService.findMany({ employeeId, locationId, status });
  }

  @Get('requests/:id')
  findOne(@Param('id') id: string) {
    return this.requestsService.findById(id);
  }

  @Post('requests')
  @HttpCode(HttpStatus.ACCEPTED)
  async create(@Body() body: CreateRequestDto) {
    const { request, alreadyExisted } = await this.requestsService.create(body);

    if (!alreadyExisted) {
      // async HCM validation — do not await
      this.workersService.validateSubmissionAsync(request).catch(() => {});
    }

    return request;
  }

  @Delete('requests/:id')
  cancel(@Param('id') id: string) {
    return this.requestsService.cancel(id);
  }

  @Patch('requests/:id/approve')
  async approve(@Param('id') id: string, @Body() body: { managerId?: string }) {
    const request = await this.requestsService.approve(id, body.managerId ?? 'manager');

    // async HCM deduction — do not await
    this.workersService.writeDeductionAsync(request).catch(() => {});

    return request;
  }

  @Patch('requests/:id/reject')
  reject(@Param('id') id: string, @Body() body: { managerId?: string; rejectionReason?: string }) {
    return this.requestsService.reject(id, body.managerId ?? 'manager', body.rejectionReason);
  }
}
