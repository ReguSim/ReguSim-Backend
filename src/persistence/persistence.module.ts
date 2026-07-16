import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DatabaseManagerService } from './database-manager.service';
import { EvidenceStateService } from './evidence-state.service';
import { ContextPackRegistryService } from './context-pack-registry.service';

@Global()
@Module({
  providers: [
    DatabaseManagerService,
    ContextPackRegistryService,
    AuditService,
    EvidenceStateService,
  ],
  exports: [DatabaseManagerService, ContextPackRegistryService, AuditService, EvidenceStateService],
})
export class PersistenceModule {}
