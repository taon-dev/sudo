//#region imports
import { Injectable } from '@angular/core';
import { TaonBaseAngularService } from 'taon/src';

import { TaonSudoRawMigrationController } from '../../taon-sudo/taon-sudo-raw-migration.controller';
import {
  TaonSudoRawMigrationCompatibilityReport,
  TaonSudoRawMigrationCreateOptions,
  TaonSudoRawMigrationJob,
  TaonSudoRawMigrationPlanValidation,
  TaonSudoRawMigrationRestorePlan,
  TaonSudoRawMigrationSummary,
} from '../../taon-sudo/taon-sudo-raw-migration.models';
import { TaonSudoUploadStorageController } from '../../taon-sudo/taon-sudo-upload-storage.controller';
//#endregion

@Injectable()
export class TaonSudoRawMigrationsBackofficeApiService extends TaonBaseAngularService {
  private readonly controller = this.inject(TaonSudoRawMigrationController);

  private readonly uploadController = this.inject(
    TaonSudoUploadStorageController,
  );

  getContexts(): Promise<string[]> {
    return this.json(this.controller.getRawMigrationContexts());
  }

  getSnapshots(contextName: string): Promise<TaonSudoRawMigrationSummary[]> {
    return this.json(this.controller.getRawMigrationSnapshots(contextName));
  }

  createSnapshot(
    contextName: string,
    name: string,
    options?: TaonSudoRawMigrationCreateOptions,
  ): Promise<TaonSudoRawMigrationJob> {
    return this.json(
      this.controller.createRawMigrationSnapshot(contextName, name, options),
    );
  }

  getJob(jobId: string): Promise<TaonSudoRawMigrationJob> {
    return this.json(this.controller.getRawMigrationJob(jobId));
  }

  stopJob(jobId: string): Promise<boolean> {
    return this.json(this.controller.stopRawMigrationJob(jobId));
  }

  analyzeRestore(
    contextName: string,
    snapshotId: string,
    clearAllData: boolean,
  ): Promise<TaonSudoRawMigrationCompatibilityReport> {
    return this.json(
      this.controller.analyzeRawMigrationRestore(
        contextName,
        snapshotId,
        clearAllData,
      ),
    );
  }

  validateRestorePlan(
    contextName: string,
    plan: TaonSudoRawMigrationRestorePlan,
  ): Promise<TaonSudoRawMigrationPlanValidation> {
    return this.json(
      this.controller.validateRawMigrationRestorePlan(contextName, plan),
    );
  }

  restoreSnapshot(
    contextName: string,
    snapshotId: string,
    plan: TaonSudoRawMigrationRestorePlan,
  ): Promise<TaonSudoRawMigrationJob> {
    return this.json(
      this.controller.restoreRawMigrationSnapshot(
        contextName,
        snapshotId,
        plan.clearAllData,
        plan,
      ),
    );
  }

  deleteSnapshot(contextName: string, snapshotId: string): Promise<boolean> {
    return this.json(
      this.controller.deleteRawMigrationSnapshot(contextName, snapshotId),
    );
  }

  /**
   * Uploads the ZIP in chunks (Taon multipart upload, constant memory usage)
   * and then imports it on the backend.
   */
  async importSnapshot(
    contextName: string,
    file: File,
    name: string,
    options: {
      signal?: AbortSignal;
      onProgress?: (percentage: number) => void;
      onUploaded?: () => void;
    } = {},
  ): Promise<TaonSudoRawMigrationSummary> {
    const [uploaded] = await this.uploadController.uploadFileInChunks(file, {
      fileName: file.name,
      contentType: file.type || 'application/zip',
      signal: options.signal,
      onProgress: options.onProgress,
    });
    if (!uploaded?.key) {
      throw new Error('The raw migration ZIP upload did not complete.');
    }
    options.onUploaded?.();
    return this.json(
      this.controller.importRawMigrationSnapshotFromUpload(
        contextName,
        name,
        uploaded.key,
      ),
    );
  }

  exportUrl(contextName: string, snapshotId: string): string {
    const url = new URL(
      this.controller.getThisControllerMethodFullUrl(
        'exportRawMigrationSnapshot',
      ),
      globalThis.location.href,
    );
    url.searchParams.set('contextName', contextName);
    url.searchParams.set('snapshotId', snapshotId);
    return url.href;
  }

  private async json<T>(action: {
    request?: () => Promise<{ body: { json: T } }>;
  }): Promise<T> {
    if (!action.request) {
      throw new Error('The Taon raw migration request is unavailable.');
    }
    const response = await action.request();
    return response.body.json;
  }
}
