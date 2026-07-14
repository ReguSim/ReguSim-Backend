import { Body, Controller, Delete, Get, Headers, Param, Patch, Post } from '@nestjs/common';
import { envelope } from '../contracts/api-contract';
import {
  createProjectSchema,
  deleteProjectSchema,
  projectStatusSchema,
  updateProjectSchema,
} from '../domain/schemas';
import { parseSchema } from '../common/parse-schema';
import { ProjectsService } from './projects.service';

@Controller('projects')
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  list() {
    return envelope(this.projects.list());
  }

  @Post()
  create(@Headers('idempotency-key') idempotencyKey: string | undefined, @Body() body: unknown) {
    return envelope(this.projects.create(parseSchema(createProjectSchema, body), idempotencyKey));
  }

  @Get(':projectId')
  get(@Param('projectId') projectId: string) {
    return envelope(this.projects.workspace(projectId));
  }

  @Get(':projectId/workspace')
  workspace(@Param('projectId') projectId: string) {
    return envelope(this.projects.workspace(projectId));
  }

  @Patch(':projectId')
  update(@Param('projectId') projectId: string, @Body() body: unknown) {
    return envelope(this.projects.update(projectId, parseSchema(updateProjectSchema, body)));
  }

  @Post(':projectId/status')
  setStatus(@Param('projectId') projectId: string, @Body() body: unknown) {
    const input = parseSchema(projectStatusSchema, body);
    return envelope(this.projects.setStatus(projectId, input.status));
  }

  @Delete(':projectId')
  delete(@Param('projectId') projectId: string, @Body() body: unknown) {
    const input = parseSchema(deleteProjectSchema, body);
    return envelope(this.projects.delete(projectId, input.confirmProjectId));
  }
}
