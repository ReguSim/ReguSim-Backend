import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { createReportSchema } from '../domain/schemas';
import { ReportsService } from './reports.service';

@Controller('simulations/:simulationId/reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get()
  latest(@Param('simulationId') simulationId: string) {
    return envelope(this.reports.getLatest(simulationId));
  }

  @Post()
  async create(
    @Param('simulationId') simulationId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    parseSchema(createReportSchema, body ?? {});
    return envelope(await this.reports.create(simulationId, idempotencyKey));
  }
}
