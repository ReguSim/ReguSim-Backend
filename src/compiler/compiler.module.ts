import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { CompilerController } from './compiler.controller';
import { CompilerService } from './compiler.service';

@Module({
  imports: [ProjectsModule],
  controllers: [CompilerController],
  providers: [CompilerService],
  exports: [CompilerService],
})
export class CompilerModule {}
