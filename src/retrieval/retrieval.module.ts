import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { EMBEDDING_PROVIDER } from './embedding-provider';
import { ExactVectorIndex } from './exact-vector-index';
import { OllamaEmbeddingProvider } from './ollama-embedding.provider';
import { RetrievalService } from './retrieval.service';
import { RetrievalController } from './retrieval.controller';

@Module({
  imports: [ProjectsModule],
  providers: [
    ExactVectorIndex,
    OllamaEmbeddingProvider,
    { provide: EMBEDDING_PROVIDER, useExisting: OllamaEmbeddingProvider },
    RetrievalService,
  ],
  controllers: [RetrievalController],
  exports: [RetrievalService, ExactVectorIndex, EMBEDDING_PROVIDER],
})
export class RetrievalModule {}
