import { Body, Controller, Param, Post } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { retrievalIndexSchema, retrievalQuerySchema } from './retrieval-query';
import { RetrievalService } from './retrieval.service';

@Controller('projects/:projectId/retrieval')
export class RetrievalController {
  constructor(private readonly retrieval: RetrievalService) {}

  @Post('index')
  async index(@Param('projectId') projectId: string, @Body() body: unknown) {
    const input = parseSchema(retrievalIndexSchema, body ?? {});
    return envelope(await this.retrieval.indexProject(projectId, input.passageIds));
  }

  @Post('search')
  async search(@Param('projectId') projectId: string, @Body() body: unknown) {
    const input = parseSchema(retrievalQuerySchema, body);
    await this.retrieval.indexProject(projectId);
    return envelope(await this.retrieval.search(projectId, input));
  }
}
