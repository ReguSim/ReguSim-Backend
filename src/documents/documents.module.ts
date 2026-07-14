import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { DocumentsController } from './documents.controller';
import { DocumentParserService } from './document-parser.service';
import { DocumentsService } from './documents.service';

@Module({
  imports: [ProjectsModule],
  controllers: [DocumentsController],
  providers: [DocumentParserService, DocumentsService],
  exports: [DocumentsService],
})
export class DocumentsModule {}
