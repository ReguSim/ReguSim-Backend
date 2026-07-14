import { Body, Controller, Headers, Param, Patch, Post } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { reviewCandidateSchema } from '../domain/schemas';
import { CompilerService } from './compiler.service';

@Controller('projects/:projectId')
export class CompilerController {
  constructor(private readonly compiler: CompilerService) {}

  @Post('compiler-jobs')
  compile(
    @Param('projectId') projectId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return envelope(this.compiler.queue(projectId, idempotencyKey));
  }

  @Patch('compiler-candidates/:candidateId')
  review(
    @Param('projectId') projectId: string,
    @Param('candidateId') candidateId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.compiler.review(projectId, candidateId, parseSchema(reviewCandidateSchema, body)),
    );
  }

  @Post('evidence-snapshots')
  freezeEvidence(@Param('projectId') projectId: string) {
    return envelope(this.compiler.freezeEvidence(projectId));
  }
}
