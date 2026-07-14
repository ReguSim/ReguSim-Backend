import { Module } from '@nestjs/common';
import { DocumentsController } from './documents.controller';
import { DocumentParserService } from './document-parser.service';
import { DocumentsService } from './documents.service';

@Module({
  controllers: [DocumentsController],
  providers: [DocumentParserService, DocumentsService],
  exports: [DocumentsService],
})
export class DocumentsModule {}
