import { Controller, Get, Param, Post } from '@nestjs/common';
import { envelope } from '../contracts/api-contract';
import { JobsService } from './jobs.service';

@Controller('jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Get(':jobId')
  get(@Param('jobId') jobId: string) {
    return envelope(this.jobs.get(jobId));
  }

  @Post(':jobId/cancel')
  cancel(@Param('jobId') jobId: string) {
    return envelope(this.jobs.requestCancel(jobId));
  }
}
