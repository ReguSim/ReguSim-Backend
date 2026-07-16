import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { EMBEDDING_PROVIDER } from './embedding-provider';
import { ExactVectorIndex } from './exact-vector-index';
import { OllamaEmbeddingProvider } from './ollama-embedding.provider';
import { PersistentVectorIndexService } from './persistent-vector-index.service';
import { RetrievalService } from './retrieval.service';
import { RetrievalController } from './retrieval.controller';

@Module({
  imports: [ProjectsModule],
  providers: [
    ExactVectorIndex,
    PersistentVectorIndexService,
    OllamaEmbeddingProvider,
    { provide: EMBEDDING_PROVIDER, useExisting: OllamaEmbeddingProvider },
    RetrievalService,
  ],
  controllers: [RetrievalController],
  exports: [RetrievalService, ExactVectorIndex, PersistentVectorIndexService, EMBEDDING_PROVIDER],
})
export class RetrievalModule {}
