import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { DataDirectoryLock } from './data-directory-lock';
import { RuntimeConfigService } from './runtime-config.service';

@Injectable()
export class DataDirectoryLockService implements OnApplicationShutdown {
  private readonly logger = new Logger(DataDirectoryLockService.name);
  private readonly lock: DataDirectoryLock;

  constructor(config: RuntimeConfigService) {
    this.lock = DataDirectoryLock.acquire(config.dataDirectory);
  }

  get isHeld(): boolean {
    return this.lock.isHeld;
  }

  get instanceId(): string {
    return this.lock.receipt.instanceId;
  }

  onApplicationShutdown(): void {
    if (!this.lock.release() && this.lock.isHeld) {
      this.logger.error('Receipt lock tidak berubah kepemilikan; cleanup otomatis ditolak.');
    }
  }
}
