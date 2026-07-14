import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DatabaseManagerService } from './database-manager.service';
import { EvidenceStateService } from './evidence-state.service';

@Global()
@Module({
  providers: [DatabaseManagerService, AuditService, EvidenceStateService],
  exports: [DatabaseManagerService, AuditService, EvidenceStateService],
})
export class PersistenceModule {}
