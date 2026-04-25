import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HcmService } from './hcm.service';

@Controller()
export class HcmController {
  constructor(private readonly hcmService: HcmService) {}

  private async guard() {
    await this.hcmService.applySimulationDelay();
    if (this.hcmService.isServiceDown()) {
      throw new ServiceUnavailableException('HCM is down (simulated)');
    }
  }

  @Get('hcm/balance/:employeeId/:locationId/:leaveType')
  async getBalance(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Param('leaveType') leaveType: string,
  ) {
    await this.guard();
    if (this.hcmService.isErrorMode()) {
      throw new HttpException({ error: 'INSUFFICIENT_BALANCE' }, HttpStatus.UNPROCESSABLE_ENTITY);
    }
    return this.hcmService.getBalance(employeeId, locationId, leaveType);
  }

  @Post('hcm/balance/deduct')
  async deduct(@Body() body: any) {
    await this.guard();
    return this.hcmService.deduct(body);
  }

  @Get('hcm/balances/batch')
  async getBatch() {
    await this.guard();
    return this.hcmService.getAllBalances();
  }

  // --- Seed endpoint (for test setup) ---
  @Post('hcm/seed')
  seed(@Body() body: any) {
    this.hcmService.seed(body);
    return { ok: true };
  }

  // --- Simulation controls ---
  @Post('hcm/simulate/anniversary')
  async anniversary(@Body() body: any) {
    return this.hcmService.simulateAnniversary(
      body.employeeId,
      body.locationId,
      body.leaveType,
      body.additionalDays,
    );
  }

  @Post('hcm/simulate/error-mode')
  setErrorMode(@Body() body: { enabled: boolean }) {
    this.hcmService.setErrorMode(body.enabled);
    return { ok: true };
  }

  @Post('hcm/simulate/delay')
  setDelay(@Body() body: { delayMs: number }) {
    this.hcmService.setDelay(body.delayMs);
    return { ok: true };
  }

  @Post('hcm/simulate/down')
  setDown(@Body() body: { down: boolean }) {
    this.hcmService.setDown(body.down);
    return { ok: true };
  }

  @Post('hcm/simulate/reset')
  reset() {
    this.hcmService.setDown(false);
    this.hcmService.setDelay(0);
    this.hcmService.setErrorMode(false);
    return { ok: true };
  }
}
