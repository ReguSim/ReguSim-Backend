import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { chatMessageSchema } from '../domain/schemas';
import { ChatsService } from './chats.service';

@Controller('simulations/:simulationId/entities/:stakeholderId/chat')
export class ChatsController {
  constructor(private readonly chats: ChatsService) {}

  @Get()
  get(
    @Param('simulationId') simulationId: string,
    @Param('stakeholderId') stakeholderId: string,
  ) {
    return envelope(this.chats.get(simulationId, stakeholderId));
  }

  @Post()
  async send(
    @Param('simulationId') simulationId: string,
    @Param('stakeholderId') stakeholderId: string,
    @Body() body: unknown,
  ) {
    const input = parseSchema(chatMessageSchema, body);
    return envelope(await this.chats.send(simulationId, stakeholderId, input.message));
  }
}
