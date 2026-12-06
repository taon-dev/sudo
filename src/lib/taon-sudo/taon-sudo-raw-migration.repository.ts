//#region imports
import { open } from 'node:fs/promises'; // @esmRemove
import type { FileHandle } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream'; // @esmRemove
import { pipeline } from 'node:stream/promises'; // @esmRemove

import type { R2Bucket } from '@cloudflare/workers-types';
import {
  Reader,
  TextReader,
  TextWriter,
  ZipReader,
  ZipWriter,
} from '@zip.js/zip.js';
import type { FileEntry } from '@zip.js/zip.js';
import type { Dirent } from 'fs-extra';
import {
  ClassHelpers,
  EndpointContext,
  Models,
  TaonBaseCustomRepository,
  TaonBaseStorageController,
  TaonRepository,
  TaonUploadedFile,
  TaonStorageObject,
} from 'taon/src';
import type { QueryRunner, Repository } from 'taon-typeorm/src';
import { fse, GlobalStorage, path, UtilsOs } from 'tnp-core/src';

import {
  TaonSudoRawMigrationBucketController,
  TaonSudoRawMigrationColumn,
  TaonSudoRawMigrationColumnValueMapping,
  TaonSudoRawMigrationColumnValueStrategy,
  TaonSudoRawMigrationCompatibilityReport,
  TaonSudoRawMigrationEntity,
  TaonSudoRawMigrationEntityMapping,
  TaonSudoRawMigrationFile,
  TaonSudoRawMigrationJobUpdate,
  TaonSudoRawMigrationManifest,
  TaonSudoRawMigrationPlanIssue,
  TaonSudoRawMigrationPlanValidation,
  TaonSudoRawMigrationRestorePlan,
  TaonSudoRawMigrationSchemaEntity,
  TaonSudoRawMigrationSummary,
} from './taon-sudo-raw-migration.models';
import { hasColumnValueStrategy } from './taon-sudo-raw-migration.utils';
import { TaonSudoSnapshotEntity } from './taon-sudo-snapshot.entity';
import { TaonSudoUtils } from './taon-sudo.utils';
//#endregion

//#region analyze restore backend
async function analyzeRestoreBackend(
  this: TaonSudoRawMigrationRepository,
  context: EndpointContext,
  snapshotId: string,
  clearAllData: boolean,
): Promise<TaonSudoRawMigrationCompatibilityReport> {
  //#region @websqlFunc
  this.requireSqlConnection(context);
  this.assertSnapshotId(snapshotId);
  const manifest = await this.readManifest(context, snapshotId);
  if (!manifest) {
    throw new Error(`Raw migration snapshot "${snapshotId}" was not found.`);
  }
  this.assertManifest(manifest, context.contextName);

  const currentEntities = this.currentSchemaEntities(context);
  const snapshotEntities: TaonSudoRawMigrationSchemaEntity[] = [];
  for (const entity of manifest.sqlEntities) {
    const current = currentEntities.find(
      item => item.tableName === entity.tableName,
    );
    const rowColumns = await this.readFirstRowColumns(
      context,
      this.snapshotPrefix(context, snapshotId) + entity.file,
    );
    const legacyColumnByPropertyPath = new Map(
      (current?.columns || [])
        .filter(column => column.propertyPath)
        .map(column => [column.propertyPath!, column.databaseName]),
    );
    const storedColumns = rowColumns.length ? rowColumns : entity.columns;
    const metadataByName = new Map<string, TaonSudoRawMigrationColumn>();
    for (const column of entity.columnMetadata || []) {
      metadataByName.set(column.databaseName, column);
      if (column.propertyPath) {
        metadataByName.set(column.propertyPath, column);
      }
    }
    snapshotEntities.push({
      name: entity.name,
      tableName: entity.tableName,
      columns: storedColumns.map(storedName => {
        const metadata = metadataByName.get(storedName);
        const databaseName =
          metadata?.databaseName ||
          legacyColumnByPropertyPath.get(storedName) ||
          storedName;
        return {
          ...(metadata || {}),
          databaseName,
          propertyPath: metadata?.propertyPath || storedName,
        };
      }),
      foreignKeys: entity.foreignKeys || [],
    });
  }

  const entities = snapshotEntities.map(snapshot => {
    const current = currentEntities.find(
      item => item.tableName === snapshot.tableName,
    );
    const columns = snapshot.columns.map(snapshotColumn => {
      const destination = current?.columns.find(
        column =>
          column.databaseName === snapshotColumn.databaseName ||
          (!!snapshotColumn.propertyPath &&
            column.propertyPath === snapshotColumn.propertyPath),
      );
      const compatible =
        !!destination &&
        this.areColumnTypesCompatible(snapshotColumn, destination);
      return {
        snapshot: snapshotColumn,
        current: destination,
        status: !destination
          ? ('missing' as const)
          : compatible
            ? ('compatible' as const)
            : ('incompatible' as const),
        reason:
          destination && !compatible
            ? `Column types differ (${snapshotColumn.type || 'unknown'} -> ${destination.type || 'unknown'}).`
            : undefined,
      };
    });
    return {
      snapshot,
      current,
      status: !current
        ? ('missing' as const)
        : columns.every(column => column.status === 'compatible') &&
            current.columns.every(column =>
              snapshot.columns.some(
                snapshotColumn =>
                  snapshotColumn.databaseName === column.databaseName,
              ),
            )
          ? ('compatible' as const)
          : ('columns-differ' as const),
      columns,
    };
  });
  const snapshotBucketControllers = manifest.bucketControllers.map(
    item => item.name,
  );
  const currentBucketControllers = this.getIncludedBucketControllers(
    context,
  ).map(item => item.name);
  const snapshotSchemaFingerprint = await this.schemaFingerprint({
    entities: snapshotEntities,
    buckets: snapshotBucketControllers,
  });
  const currentSchemaFingerprint = await this.schemaFingerprint({
    entities: currentEntities,
    buckets: currentBucketControllers,
  });
  const suggestedPlan: TaonSudoRawMigrationRestorePlan = {
    format: 'taon-sudo-raw-migration-restore-plan',
    version: 1,
    snapshotId,
    snapshotSchemaFingerprint,
    currentSchemaFingerprint,
    clearAllData,
    entities: entities.map(compatibility => ({
      sourceTableName: compatibility.snapshot.tableName,
      destinationTableName:
        compatibility.status === 'missing'
          ? null
          : compatibility.current!.tableName,
      selected: compatibility.status !== 'missing',
      columns: compatibility.snapshot.columns.map(column => ({
        sourceColumn: column.databaseName,
        destinationColumn:
          compatibility.current?.columns.find(
            destination =>
              destination.databaseName === column.databaseName ||
              (!!column.propertyPath &&
                destination.propertyPath === column.propertyPath),
          )?.databaseName || null,
      })),
      columnValues: (compatibility.current?.columns || [])
        .filter(
          destination =>
            !compatibility.snapshot.columns.some(
              column =>
                column.databaseName === destination.databaseName ||
                (!!column.propertyPath &&
                  column.propertyPath === destination.propertyPath),
            ),
        )
        .map(destination => ({
          destinationColumn: destination.databaseName,
          ...(destination.nullable
            ? { strategy: 'set-null' as const }
            : destination.default !== undefined
              ? { strategy: 'database-default' as const }
              : {}),
        })),
    })),
    bucketControllers: snapshotBucketControllers.filter(name =>
      currentBucketControllers.includes(name),
    ),
  };
  const missingBucketControllers = snapshotBucketControllers.filter(
    name => !currentBucketControllers.includes(name),
  );
  const newBucketControllers = currentBucketControllers.filter(
    name => !snapshotBucketControllers.includes(name),
  );
  return {
    snapshotId,
    snapshotSchemaFingerprint,
    currentSchemaFingerprint,
    snapshotEntities,
    currentEntities,
    entities,
    newEntities: currentEntities.filter(
      current =>
        !snapshotEntities.some(
          snapshot => snapshot.tableName === current.tableName,
        ),
    ),
    snapshotBucketControllers,
    currentBucketControllers,
    missingBucketControllers,
    newBucketControllers,
    schemasCompatible:
      entities.every(entity => entity.status === 'compatible') &&
      missingBucketControllers.length === 0 &&
      newBucketControllers.length === 0,
    suggestedPlan,
  };
  //#endregion
}
//#endregion

function isColumnValueMappingShape(
  value: unknown,
): value is TaonSudoRawMigrationColumnValueMapping {
  //#region @websqlFunc
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const mapping = value as Record<string, unknown>;

  if (typeof mapping.destinationColumn !== 'string') {
    return false;
  }

  switch (mapping.strategy) {
    case undefined:
    case 'set-null':
    case 'database-default':
    case 'uuid':
    case 'current-timestamp':
      return true;

    case 'constant': {
      const { value: constant } = mapping;
      return (
        constant === undefined ||
        typeof constant === 'string' ||
        typeof constant === 'boolean' ||
        (typeof constant === 'number' && Number.isFinite(constant))
      );
    }

    case 'sequential': {
      const { start, step } = mapping;
      return (
        (start === undefined ||
          (typeof start === 'number' && Number.isFinite(start))) &&
        (step === undefined ||
          (typeof step === 'number' && Number.isFinite(step)))
      );
    }

    case 'random': {
      const { min, max } = mapping;
      return (
        (min === undefined ||
          (typeof min === 'number' && Number.isSafeInteger(min))) &&
        (max === undefined ||
          (typeof max === 'number' && Number.isSafeInteger(max)))
      );
    }

    case 'hash': {
      const { algorithm, mode, sourceColumns } = mapping;
      return (
        (algorithm === undefined || algorithm === 'sha256') &&
        (mode === undefined || mode === 'deterministic' || mode === 'random') &&
        (sourceColumns === undefined ||
          (Array.isArray(sourceColumns) &&
            sourceColumns.every(column => typeof column === 'string')))
      );
    }

    case 'copy':
      return (
        mapping.sourceColumn === undefined ||
        typeof mapping.sourceColumn === 'string'
      );

    default:
      return false;
  }
  //#endregion
}

function isRestorePlanShape(
  value: unknown,
): value is TaonSudoRawMigrationRestorePlan {
  //#region @websqlFunc
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const plan = value as Partial<TaonSudoRawMigrationRestorePlan>;
  return (
    plan.format === 'taon-sudo-raw-migration-restore-plan' &&
    plan.version === 1 &&
    typeof plan.snapshotId === 'string' &&
    typeof plan.snapshotSchemaFingerprint === 'string' &&
    typeof plan.currentSchemaFingerprint === 'string' &&
    typeof plan.clearAllData === 'boolean' &&
    Array.isArray(plan.entities) &&
    plan.entities.every(
      mapping =>
        !!mapping &&
        typeof mapping.sourceTableName === 'string' &&
        (mapping.destinationTableName === null ||
          typeof mapping.destinationTableName === 'string') &&
        typeof mapping.selected === 'boolean' &&
        Array.isArray(mapping.columns) &&
        mapping.columns.every(
          column =>
            !!column &&
            typeof column.sourceColumn === 'string' &&
            (column.destinationColumn === null ||
              typeof column.destinationColumn === 'string'),
        ) &&
        (mapping.columnValues === undefined ||
          (Array.isArray(mapping.columnValues) &&
            mapping.columnValues.every(isColumnValueMappingShape))),
    ) &&
    Array.isArray(plan.bucketControllers) &&
    plan.bucketControllers.every(name => typeof name === 'string')
  );
  //#endregion
}

function sqlTypeFamily(
  type: string | undefined,
): 'number' | 'string' | 'boolean' | 'date' | 'other' {
  //#region @websqlFunc
  const normalized = (type || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\(.*/, '');
  if (
    /^(tinyint|smallint|mediumint|int|integer|bigint|serial|smallserial|bigserial|decimal|numeric|float|double|real|number)/.test(
      normalized,
    )
  ) {
    return 'number';
  }
  if (/^(bool|boolean)$/.test(normalized)) {
    return 'boolean';
  }
  if (/^(date|datetime|timestamp|timestamptz|time|timetz)/.test(normalized)) {
    return 'date';
  }
  if (
    /^(char|varchar|nvarchar|nchar|text|string|clob|uuid|enum|json)/.test(
      normalized,
    )
  ) {
    return 'string';
  }
  return 'other';
  //#endregion
}

function isIntegerSqlType(type: string | undefined): boolean {
  //#region @websqlFunc
  const normalized = (type || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\(.*/, '');
  return /^(tinyint|smallint|mediumint|int|integer|bigint|serial|smallserial|bigserial)/.test(
    normalized,
  );
  //#endregion
}

function columnValueStrategyError(
  mapping: TaonSudoRawMigrationColumnValueMapping,
  destination: TaonSudoRawMigrationColumn,
  source: TaonSudoRawMigrationSchemaEntity,
  repository: TaonSudoRawMigrationRepository,
): string | undefined {
  //#region @websqlFunc
  const strategy = mapping.strategy;
  if (!hasColumnValueStrategy(mapping)) {
    return undefined;
  }

  const family = sqlTypeFamily(destination.type);
  const numeric = family === 'number';
  const string = family === 'string';
  switch (strategy) {
    case 'set-null':
      return destination.nullable
        ? undefined
        : 'Set NULL is only valid for nullable columns.';
    case 'database-default':
      return destination.default !== undefined
        ? undefined
        : 'This column has no database default.';
    case 'constant': {
      if (mapping.value === undefined) {
        return 'A constant value is required.';
      }
      if (numeric && typeof mapping.value !== 'number') {
        return 'A numeric column requires a numeric constant.';
      }
      if (
        numeric &&
        isIntegerSqlType(destination.type) &&
        typeof mapping.value === 'number' &&
        !Number.isInteger(mapping.value)
      ) {
        return 'An integer column requires an integer constant.';
      }
      if (family === 'boolean' && typeof mapping.value !== 'boolean') {
        return 'A boolean column requires true or false.';
      }
      if (family === 'date') {
        if (
          typeof mapping.value !== 'string' ||
          Number.isNaN(Date.parse(mapping.value))
        ) {
          return 'A date/time column requires a valid date string.';
        }
      } else if (
        string &&
        typeof mapping.value !== 'string' &&
        typeof mapping.value !== 'number'
      ) {
        return 'A string column requires a string or numeric constant.';
      }
      if (
        typeof mapping.value === 'number' &&
        !Number.isFinite(mapping.value)
      ) {
        return 'The constant must be a finite number.';
      }
      return undefined;
    }
    case 'sequential':
      return (numeric || string) &&
        typeof mapping.start === 'number' &&
        Number.isFinite(mapping.start) &&
        typeof mapping.step === 'number' &&
        Number.isFinite(mapping.step) &&
        mapping.step !== 0 &&
        (!numeric ||
          !isIntegerSqlType(destination.type) ||
          (Number.isInteger(mapping.start) && Number.isInteger(mapping.step)))
        ? undefined
        : 'Sequential values require a numeric or string column, a finite start and non-zero step; integer columns require integer values.';
    case 'random':
      return (numeric || string) &&
        Number.isSafeInteger(mapping.min) &&
        Number.isSafeInteger(mapping.max) &&
        mapping.min! <= mapping.max!
        ? undefined
        : 'Random values require a numeric or string column and a valid integer range.';
    case 'uuid':
      return string
        ? undefined
        : 'UUID values are only valid for string columns.';
    case 'hash': {
      if (!string) {
        return 'Hash values are only valid for string columns.';
      }
      if (mapping.algorithm !== 'sha256') {
        return 'Select the supported SHA-256 hash algorithm.';
      }
      if (mapping.mode === 'random') {
        return mapping.sourceColumns?.length
          ? 'Random hashes cannot use source columns.'
          : undefined;
      }
      if (mapping.mode !== 'deterministic' || !mapping.sourceColumns?.length) {
        return 'Deterministic hashes require at least one source column.';
      }
      const sourceNames = new Set(
        source.columns.map(column => column.databaseName),
      );
      return mapping.sourceColumns.every(name => sourceNames.has(name))
        ? undefined
        : 'A hash source column does not exist in the snapshot.';
    }
    case 'current-timestamp':
      return family === 'date'
        ? undefined
        : 'Current timestamp is only valid for date/time columns.';
    case 'copy': {
      const sourceColumn = source.columns.find(
        column => column.databaseName === mapping.sourceColumn,
      );
      if (!sourceColumn) {
        return 'Select a source snapshot column to copy.';
      }
      return repository.areColumnTypesCompatible(sourceColumn, destination)
        ? undefined
        : 'The selected source column has an incompatible type.';
    }
  }
  return 'Unsupported value-generation strategy.';
  //#endregion
}

//#region validate plan
function validatePlan(
  this: TaonSudoRawMigrationRepository,
  report: TaonSudoRawMigrationCompatibilityReport,
  plan: TaonSudoRawMigrationRestorePlan,
): TaonSudoRawMigrationPlanValidation {
  //#region @websqlFunc
  const errors: TaonSudoRawMigrationPlanIssue[] = [];
  const warnings: TaonSudoRawMigrationPlanIssue[] = [];
  const error = (
    code: TaonSudoRawMigrationPlanIssue['code'],
    message: string,
    details: Partial<TaonSudoRawMigrationPlanIssue> = {},
  ): void => {
    errors.push({ code, message, ...details });
  };

  if (!isRestorePlanShape(plan)) {
    error('INVALID_FORMAT', 'The restore plan format is invalid.');
    return {
      valid: false,
      errors,
      warnings,
      selectedEntityCount: 0,
      selectedBucketControllerCount: 0,
    };
  }
  if (
    plan.snapshotId !== report.snapshotId ||
    plan.snapshotSchemaFingerprint !== report.snapshotSchemaFingerprint
  ) {
    error(
      'SNAPSHOT_CHANGED',
      'The snapshot schema no longer matches this restore plan.',
    );
  }
  if (plan.currentSchemaFingerprint !== report.currentSchemaFingerprint) {
    error(
      'CURRENT_SCHEMA_CHANGED',
      'The current database schema changed after the restore plan was created.',
    );
  }

  const selected = plan.entities.filter(mapping => mapping.selected);
  const selectedDestinationTables = new Set(
    selected.flatMap(mapping =>
      typeof mapping.destinationTableName === 'string'
        ? [mapping.destinationTableName]
        : [],
    ),
  );
  const destinationTables = new Set<string>();
  const sourceTables = new Set<string>();
  for (const mapping of plan.entities) {
    const source = report.snapshotEntities.find(
      entity => entity.tableName === mapping.sourceTableName,
    );
    if (!source) {
      error(
        'UNKNOWN_SOURCE_ENTITY',
        `Snapshot table "${mapping.sourceTableName}" does not exist.`,
        { sourceTableName: mapping.sourceTableName },
      );
      continue;
    }
    if (sourceTables.has(source.tableName)) {
      error(
        'INVALID_FORMAT',
        `Snapshot table "${source.tableName}" is mapped more than once.`,
        { sourceTableName: source.tableName },
      );
      continue;
    }
    sourceTables.add(source.tableName);
    if (!mapping.selected) {
      continue;
    }
    const destination = report.currentEntities.find(
      entity => entity.tableName === mapping.destinationTableName,
    );
    if (!destination) {
      error(
        'UNKNOWN_DESTINATION_ENTITY',
        `Destination table "${mapping.destinationTableName || ''}" does not exist.`,
        { sourceTableName: mapping.sourceTableName },
      );
      continue;
    }
    if (destinationTables.has(destination.tableName)) {
      error(
        'DUPLICATE_DESTINATION_ENTITY',
        `Multiple snapshot tables map to "${destination.tableName}".`,
        { destinationTableName: destination.tableName },
      );
    }
    destinationTables.add(destination.tableName);
    const mappedDestinations = new Set<string>();
    const mappedSources = new Set<string>();
    for (const columnMapping of mapping.columns) {
      const sourceColumn = source.columns.find(
        column => column.databaseName === columnMapping.sourceColumn,
      );
      if (!sourceColumn) {
        error(
          'UNKNOWN_SOURCE_COLUMN',
          `Snapshot column "${columnMapping.sourceColumn}" does not exist.`,
          {
            sourceTableName: source.tableName,
            sourceColumn: columnMapping.sourceColumn,
          },
        );
        continue;
      }
      if (mappedSources.has(sourceColumn.databaseName)) {
        error(
          'INVALID_FORMAT',
          `Snapshot column "${source.tableName}.${sourceColumn.databaseName}" is mapped more than once.`,
          {
            sourceTableName: source.tableName,
            sourceColumn: sourceColumn.databaseName,
          },
        );
        continue;
      }
      mappedSources.add(sourceColumn.databaseName);
      if (columnMapping.destinationColumn === null) {
        continue;
      }
      const destinationColumn = destination.columns.find(
        column => column.databaseName === columnMapping.destinationColumn,
      );
      if (!destinationColumn) {
        error(
          'UNKNOWN_DESTINATION_COLUMN',
          `Destination column "${columnMapping.destinationColumn}" does not exist.`,
          {
            destinationTableName: destination.tableName,
            destinationColumn: columnMapping.destinationColumn,
          },
        );
        continue;
      }
      if (mappedDestinations.has(destinationColumn.databaseName)) {
        error(
          'DUPLICATE_DESTINATION_COLUMN',
          `Multiple columns map to "${destination.tableName}.${destinationColumn.databaseName}".`,
          {
            destinationTableName: destination.tableName,
            destinationColumn: destinationColumn.databaseName,
          },
        );
      }
      mappedDestinations.add(destinationColumn.databaseName);
      if (!this.areColumnTypesCompatible(sourceColumn, destinationColumn)) {
        error(
          'INCOMPATIBLE_COLUMN_TYPE',
          `Column "${source.tableName}.${sourceColumn.databaseName}" is not compatible with "${destination.tableName}.${destinationColumn.databaseName}".`,
          {
            sourceTableName: source.tableName,
            sourceColumn: sourceColumn.databaseName,
            destinationTableName: destination.tableName,
            destinationColumn: destinationColumn.databaseName,
          },
        );
      }
    }
    for (const sourceColumn of source.columns) {
      if (!mappedSources.has(sourceColumn.databaseName)) {
        error(
          'UNKNOWN_SOURCE_COLUMN',
          `Snapshot column "${source.tableName}.${sourceColumn.databaseName}" has no mapping decision.`,
          {
            sourceTableName: source.tableName,
            sourceColumn: sourceColumn.databaseName,
          },
        );
      }
    }
    const valueDestinations = new Set<string>();
    for (const valueMapping of mapping.columnValues || []) {
      const destinationColumn = destination.columns.find(
        column => column.databaseName === valueMapping.destinationColumn,
      );
      if (!destinationColumn) {
        error(
          'UNKNOWN_DESTINATION_COLUMN',
          `Destination column "${valueMapping.destinationColumn}" does not exist.`,
          {
            destinationTableName: destination.tableName,
            destinationColumn: valueMapping.destinationColumn,
          },
        );
        continue;
      }
      if (
        mappedDestinations.has(destinationColumn.databaseName) ||
        valueDestinations.has(destinationColumn.databaseName)
      ) {
        error(
          'DUPLICATE_DESTINATION_COLUMN',
          `Destination column "${destination.tableName}.${destinationColumn.databaseName}" has more than one value mapping.`,
          {
            destinationTableName: destination.tableName,
            destinationColumn: destinationColumn.databaseName,
          },
        );
        continue;
      }
      valueDestinations.add(destinationColumn.databaseName);
      if (!hasColumnValueStrategy(valueMapping)) {
        continue;
      }
      const strategyError = columnValueStrategyError(
        valueMapping,
        destinationColumn,
        source,
        this,
      );
      if (strategyError) {
        error(
          'INVALID_COLUMN_VALUE_STRATEGY',
          `Value strategy for "${destination.tableName}.${destinationColumn.databaseName}" is invalid: ${strategyError}`,
          {
            sourceTableName: source.tableName,
            destinationTableName: destination.tableName,
            destinationColumn: destinationColumn.databaseName,
          },
        );
        continue;
      }
      mappedDestinations.add(destinationColumn.databaseName);
      if (
        (valueMapping.strategy === 'random' ||
          (valueMapping.strategy === 'hash' &&
            valueMapping.mode === 'random')) &&
        (destinationColumn.primary || destinationColumn.unique)
      ) {
        warnings.push({
          code: 'COLUMN_VALUE_MAY_CONFLICT',
          message: `Generated values for "${destination.tableName}.${destinationColumn.databaseName}" are not guaranteed to be unique; a database constraint may reject the restore.`,
          destinationTableName: destination.tableName,
          destinationColumn: destinationColumn.databaseName,
        });
      }
    }
    if (mappedDestinations.size === 0) {
      error(
        'INVALID_FORMAT',
        `Selected snapshot table "${source.tableName}" must map at least one destination column.`,
        { sourceTableName: source.tableName },
      );
    }
    for (const column of destination.columns) {
      if (
        !mappedDestinations.has(column.databaseName) &&
        !column.nullable &&
        !column.generated &&
        column.default === undefined
      ) {
        error(
          'MISSING_REQUIRED_COLUMN',
          `Required destination column "${destination.tableName}.${column.databaseName}" has no mapping or database default.`,
          {
            destinationTableName: destination.tableName,
            destinationColumn: column.databaseName,
          },
        );
      }
    }
    if (
      !plan.clearAllData &&
      destination.columns
        .filter(column => column.primary)
        .some(column => !mappedDestinations.has(column.databaseName))
    ) {
      error(
        'MISSING_PRIMARY_KEY',
        `Overlay restore requires every primary-key column of "${destination.tableName}" to be mapped.`,
        { destinationTableName: destination.tableName },
      );
    }
    for (const foreignKey of destination.foreignKeys) {
      if (!selectedDestinationTables.has(foreignKey.referencedTableName)) {
        warnings.push({
          code: 'FOREIGN_KEY_DEPENDENCY',
          message: `"${destination.tableName}" references unselected table "${foreignKey.referencedTableName}"; existing rows must satisfy the constraint.`,
          destinationTableName: destination.tableName,
        });
      }
    }
  }
  for (const source of report.snapshotEntities) {
    if (!sourceTables.has(source.tableName)) {
      error(
        'INVALID_FORMAT',
        `Snapshot table "${source.tableName}" has no restore or skip decision.`,
        { sourceTableName: source.tableName },
      );
    }
  }

  const bucketNames = new Set<string>();
  for (const name of plan.bucketControllers) {
    if (
      !report.snapshotBucketControllers.includes(name) ||
      !report.currentBucketControllers.includes(name)
    ) {
      error(
        'UNKNOWN_BUCKET_CONTROLLER',
        `Bucket controller "${name}" cannot be restored.`,
      );
    }
    if (bucketNames.has(name)) {
      error(
        'UNKNOWN_BUCKET_CONTROLLER',
        `Bucket controller "${name}" is selected more than once.`,
      );
    }
    bucketNames.add(name);
  }
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    selectedEntityCount: selected.length,
    selectedBucketControllerCount: bucketNames.size,
  };
  //#endregion
}
//#endregion

declare const FixedLengthStream: {
  new (expectedLength: number | bigint): {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  };
};

const RAW_MIGRATION_ROOT = 'TaonSudoRawMigrations';
const SNAPSHOT_FORMAT = 'taon-sudo-raw-migration';
const ROW_BATCH_SIZE = 250;
const RAW_VALUE_MARKER = '__taonSudoRawMigrationValue';

//#region encode raw value
function encodeRawValue(value: unknown): unknown {
  //#region @websqlFunc
  if (typeof value === 'bigint') {
    return { [RAW_VALUE_MARKER]: 'bigint', value: value.toString() };
  }
  if (value instanceof Date) {
    return { [RAW_VALUE_MARKER]: 'date', value: value.toISOString() };
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return {
      [RAW_VALUE_MARKER]: 'buffer',
      value: value.toString('base64'),
    };
  }
  if (value instanceof ArrayBuffer) {
    return {
      [RAW_VALUE_MARKER]: 'uint8array',
      value: Array.from(new Uint8Array(value)),
    };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      [RAW_VALUE_MARKER]: 'uint8array',
      value: Array.from(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      ),
    };
  }
  if (Array.isArray(value)) {
    return value.map(encodeRawValue);
  }
  if (value && typeof value === 'object') {
    const encoded = Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, encodeRawValue(child)]),
    );
    if (RAW_VALUE_MARKER in value) {
      return { [RAW_VALUE_MARKER]: 'object', value: encoded };
    }
    return encoded;
  }
  return value;
  //#endregion
}
//#endregion

//#region decode raw value
function decodeRawValue(value: unknown): unknown {
  //#region @websqlFunc
  if (Array.isArray(value)) {
    return value.map(decodeRawValue);
  }
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (
      typeof object[RAW_VALUE_MARKER] === 'string' &&
      Object.keys(object).length === 2 &&
      'value' in object
    ) {
      switch (object[RAW_VALUE_MARKER]) {
        case 'bigint':
          return BigInt(String(object.value));
        case 'date':
          return new Date(String(object.value));
        case 'buffer':
          return Buffer.from(String(object.value), 'base64');
        case 'uint8array':
          if (
            Array.isArray(object.value) &&
            object.value.every(
              item => Number.isInteger(item) && item >= 0 && item <= 255,
            )
          ) {
            return Uint8Array.from(object.value);
          }
          throw new Error('Invalid binary value in raw migration snapshot.');
        case 'object':
          return decodeRawValue(object.value);
      }
    }
    return Object.fromEntries(
      Object.entries(object).map(([key, child]) => [
        key,
        decodeRawValue(child),
      ]),
    );
  }
  return value;
  //#endregion
}
//#endregion

//#region models
interface SnapshotOptions {
  onProgress: (update: TaonSudoRawMigrationJobUpdate) => void;
  isCancelled: () => boolean;
  includedTables?: string[];
  includedBuckets?: string[];
}

interface RestoreOptions {
  jobId: string;
  clearAllData?: boolean;
  plan?: TaonSudoRawMigrationRestorePlan;
  onProgress: (update: TaonSudoRawMigrationJobUpdate) => void;
}

interface ImportSnapshotSource {
  /**
   * Cloudflare only: bucket containing file.tempKeyOrPath
   * (defaults to TAON_TEMP_STORAGE).
   */
  r2Bucket?: R2Bucket;
  /**
   * Replaces default temporary file removal.
   */
  cleanup?: () => Promise<void>;
}

interface BucketBackup {
  controllerName: string;
  files: TaonStorageObject[];
}

class LocalZipRangeReader extends Reader<undefined> {
  constructor(
    private readonly file: FileHandle,
    size: number,
  ) {
    super(undefined);
    this.size = size;
  }

  //#region methods / read uint8 array
  override async readUint8Array(
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    //#region @websqlFunc
    //#region @backendFunc
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      throw new Error('Invalid ZIP file range.');
    }
    const requested = Math.min(length, Math.max(0, this.size - offset));
    const result = new Uint8Array(requested);
    let read = 0;
    while (read < requested) {
      const resultRead = await this.file.read(
        result,
        read,
        requested - read,
        offset + read,
      );
      if (resultRead.bytesRead === 0) {
        break;
      }
      read += resultRead.bytesRead;
    }
    return result.subarray(0, read);
    //#endregion
    //#endregion
  }
  //#endregion
}

class R2ZipRangeReader extends Reader<undefined> {
  constructor(
    private readonly bucket: R2Bucket,
    private readonly key: string,
    size: number,
  ) {
    super(undefined);
    this.size = size;
  }

  //#region methods / read uint8 array
  override async readUint8Array(
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    //#region @websqlFunc
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      throw new Error('Invalid ZIP file range.');
    }
    const requested = Math.min(length, Math.max(0, this.size - offset));
    const object = await this.bucket.get(this.key, {
      range: { offset, length: requested },
    });
    if (!object) {
      throw new Error(`ZIP import source "${this.key}" disappeared.`);
    }
    const data = new Uint8Array(requested);
    const reader = object.body.getReader();
    let read = 0;
    try {
      while (read < requested) {
        const result = await reader.read();
        if (result.done) {
          break;
        }
        data.set(result.value.subarray(0, requested - read), read);
        read += Math.min(result.value.byteLength, requested - read);
      }
    } finally {
      reader.releaseLock();
    }
    return data.subarray(0, read);
    //#endregion
  }
  //#endregion
}

class RawMigrationCancelledError extends Error {
  constructor() {
    super('Raw migration snapshot creation was stopped.');
    this.name = 'RawMigrationCancelledError';
  }
}
//#endregion

@TaonRepository({
  className: 'TaonSudoRawMigrationRepository',
})
export class TaonSudoRawMigrationRepository extends TaonBaseCustomRepository {
  debugMode = false;

  //#region methods / analyze restore
  analyzeRestore(
    context: EndpointContext,
    snapshotId: string,
    clearAllData = false,
  ): Promise<TaonSudoRawMigrationCompatibilityReport> {
    //#region @websqlFunc
    //#region @backendFunc
    return analyzeRestoreBackend.call(this, context, snapshotId, clearAllData);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / validate restore plan
  async validateRestorePlan(
    context: EndpointContext,
    plan: TaonSudoRawMigrationRestorePlan,
  ): Promise<TaonSudoRawMigrationPlanValidation> {
    //#region @websqlFunc
    //#region @backendFunc
    if (!isRestorePlanShape(plan)) {
      return {
        valid: false,
        errors: [
          {
            code: 'INVALID_FORMAT',
            message: 'The restore plan format is invalid.',
          },
        ],
        warnings: [],
        selectedEntityCount: 0,
        selectedBucketControllerCount: 0,
      };
    }
    const report = await analyzeRestoreBackend.call(
      this,
      context,
      plan.snapshotId,
      plan.clearAllData,
    );
    return validatePlan.call(this, report, plan);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / list snapshots
  listSnapshots(
    context: EndpointContext,
  ): Promise<TaonSudoRawMigrationSummary[]> {
    //#region @websqlFunc
    //#region @backendFunc
    return this.listSnapshotsBackend(context);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / create snapshot
  createSnapshot(
    context: EndpointContext,
    name: string,
    options: SnapshotOptions,
  ): Promise<string> {
    //#region @websqlFunc
    //#region @backendFunc
    return this.createSnapshotBackend(context, name, options);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / delete snapshot
  deleteSnapshot(context: EndpointContext, snapshotId: string): Promise<void> {
    //#region @websqlFunc
    //#region @backendFunc
    return this.deleteSnapshotBackend(context, snapshotId);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / restore snapshot
  restoreSnapshot(
    context: EndpointContext,
    snapshotId: string,
    options: RestoreOptions,
  ): Promise<void> {
    //#region @websqlFunc
    //#region @backendFunc
    return this.restoreSnapshotBackend(context, snapshotId, options);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / export snapshot
  exportSnapshot(
    context: EndpointContext,
    snapshotId: string,
  ): Promise<ReadableStream<Uint8Array>> {
    //#region @websqlFunc
    //#region @backendFunc
    return this.exportSnapshotBackend(context, snapshotId);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / import snapshot
  /**
   * @param source optional override for where the uploaded ZIP lives
   * (e.g. a multipart-uploaded staged object) and how it is removed afterwards.
   */
  importSnapshot(
    context: EndpointContext,
    file: TaonUploadedFile,
    name: string,
    source?: ImportSnapshotSource,
  ): Promise<TaonSudoRawMigrationSummary> {
    //#region @websqlFunc
    //#region @backendFunc
    return this.importSnapshotBackend(context, file, name, source);
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / list snapshots backend
  private async listSnapshotsBackend(
    context: EndpointContext,
  ): Promise<TaonSudoRawMigrationSummary[]> {
    //#region @websqlFunc
    const prefix = this.contextPrefix(context);
    const ids: string[] = [];

    if (this.isR2Runtime()) {
      const bucket = this.getR2Bucket(context);
      let cursor: string | undefined;
      do {
        const result = await bucket.list({
          prefix,
          delimiter: '/',
          cursor,
          limit: 1000,
        });
        ids.push(
          ...(result.delimitedPrefixes || [])
            .map(item => item.slice(prefix.length).replace(/\/$/, ''))
            .filter(id => this.isSnapshotId(id)),
        );
        cursor = result.truncated ? result.cursor : undefined;
      } while (cursor);
    } else {
      const dir = this.localContextDirectory(context);
      let entries: Dirent[];
      try {
        entries = await fse.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return [];
        }
        throw error;
      }
      ids.push(
        ...entries
          .filter(entry => entry.isDirectory() && this.isSnapshotId(entry.name))
          .map(entry => entry.name),
      );
    }

    const summaries: TaonSudoRawMigrationSummary[] = [];
    const metadata = await this.snapshotMetadataRepository(context).find({
      where: { contextName: context.contextName },
    });
    const metadataById = new Map(metadata.map(item => [item.snapshotId, item]));
    for (const id of [...new Set(ids)]) {
      const manifest = await this.readManifest(context, id);
      if (manifest) {
        this.assertManifest(manifest, context.contextName);
        if (manifest.id !== id) {
          throw new Error(
            `Snapshot metadata does not match its storage identifier "${id}".`,
          );
        }
        summaries.push({
          id: manifest.id,
          contextName: manifest.contextName,
          name: metadataById.get(manifest.id)?.name || manifest.name,
          createdAt: manifest.createdAt,
          totalBytes: manifest.totalBytes,
          totalFiles: manifest.totalFiles,
        });
      }
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    //#endregion
  }
  //#endregion

  //#region methods / create snapshot backend
  private async createSnapshotBackend(
    context: EndpointContext,
    name: string,
    options: SnapshotOptions,
  ): Promise<string> {
    //#region @websqlFunc
    this.requireSqlConnection(context);
    const snapshotName = this.validateSnapshotName(name);
    const id = crypto.randomUUID();
    const stageId = `staging-${id}`;
    const stagePrefix = this.snapshotPrefix(context, stageId);
    const sqlEntities: TaonSudoRawMigrationEntity[] = [];
    const bucketControllers: TaonSudoRawMigrationBucketController[] = [];
    let totalBytes = 0;
    let totalFiles = 0;
    let completed = 0;
    const assertNotCancelled = (): void => {
      if (options.isCancelled()) {
        throw new RawMigrationCancelledError();
      }
    };

    try {
      const includedTables = options.includedTables
        ? new Set(options.includedTables)
        : null;
      const includedBuckets = options.includedBuckets
        ? new Set(options.includedBuckets)
        : null;
      const entityMetadatas = context.connection!.entityMetadatas.filter(
        item =>
          TaonSudoUtils.isRawMigrationSqlEntityIncluded(
            item.name,
            item.tableName,
          ) &&
          (!includedTables || includedTables.has(item.tableName)),
      );
      const entityTables = new Set<string>();
      for (const metadata of entityMetadatas) {
        if (entityTables.has(metadata.tableName)) {
          throw new Error(
            `SQL table "${metadata.tableName}" is mapped by multiple entities; raw migration staging cannot represent it safely.`,
          );
        }
        entityTables.add(metadata.tableName);
      }
      const controllers = this.getIncludedBucketControllers(context).filter(
        item => !includedBuckets || includedBuckets.has(item.name),
      );
      const listedControllers: {
        name: string;
        controller: TaonBaseStorageController;
        files: TaonStorageObject[];
      }[] = [];
      for (const item of controllers) {
        const instance = context.getInstanceBy(item.classFn as any) as
          | TaonBaseStorageController
          | undefined;
        if (!instance) {
          throw new Error(
            `Storage controller "${item.name}" could not be initialized in context "${context.contextName}".`,
          );
        }
        const files = await this.listBucketFiles(instance);
        listedControllers.push({
          name: item.name,
          controller: instance,
          files,
        });
      }

      const expectedTasks =
        entityMetadatas.length +
        listedControllers.reduce((sum, item) => sum + item.files.length, 0);
      options.onProgress({
        phase: 'Staging SQL tables and bucket objects',
        completed,
        total: expectedTasks,
      });

      const queryRunner = context.connection!.createQueryRunner();
      try {
        await queryRunner.connect();
        await queryRunner.startTransaction();
        for (let index = 0; index < entityMetadatas.length; index++) {
          assertNotCancelled();
          const metadata = entityMetadatas[index];
          // const classFn = context.getClassFunByClassName(metadata.name);
          // if (!classFn) {
          //   throw new Error(
          //     `SQL entity "${metadata.name}" is not registered in context "${context.contextName}".`,
          //   );
          // }
          const hasTaonRepo = !!this.ctx.getClassFunByClassName(
            metadata.tableName,
          );
          const repository = queryRunner.manager.getRepository(metadata.target);
          const columns = repository.metadata.columns.filter(column =>
            hasTaonRepo ? !column.isVirtual && !column.isVirtualProperty : true,
          );
          const primaryColumns = repository.metadata.primaryColumns;
          if (!primaryColumns.length) {
            throw new Error(
              `SQL table "${metadata.tableName}" has no primary key; stable raw migration staging is not available.`,
            );
          }
          const file = `sql/${index}.jsonl`;
          const rowsRepository = repository as Repository<
            Record<string, unknown>
          >;
          let offset = 0;
          const order = Object.fromEntries(
            primaryColumns.map(column => [column.propertyPath, 'ASC']),
          );
          await this.writeObject(context, stagePrefix + file, async write => {
            const driver = queryRunner.connection.driver;

            const escapedTableName = driver.escape(metadata.tableName);

            const orderBy = primaryColumns
              .map(column => driver.escape(column.databaseName))
              .join(', ');

            while (true) {
              assertNotCancelled();

              const rows: Record<string, unknown>[] = await queryRunner.query(
                `
        SELECT *
        FROM ${escapedTableName}
        ORDER BY ${orderBy}
        LIMIT ${ROW_BATCH_SIZE}
        OFFSET ${offset}
      `,
              );

              if (rows.length === 0) {
                break;
              }

              for (const row of rows) {
                const line = `${JSON.stringify(encodeRawValue(row))}\n`;
                const encodedLine = new TextEncoder().encode(line);

                await write(encodedLine);
                totalBytes += encodedLine.byteLength;
              }

              offset += rows.length;

              if (rows.length < ROW_BATCH_SIZE) {
                break;
              }
            }
          });
          totalFiles++;
          sqlEntities.push({
            name: metadata.name,
            tableName: metadata.tableName,
            columns: columns.map(column => column.databaseName),
            columnMetadata: columns.map(column => this.columnSchema(column)),
            foreignKeys: metadata.foreignKeys.map(key => ({
              columns: key.columns.map(column => column.databaseName),
              referencedTableName: key.referencedEntityMetadata.tableName,
              referencedColumns: key.referencedColumns.map(
                column => column.databaseName,
              ),
            })),
            file,
          });
          completed++;
          options.onProgress({
            phase: `Staged SQL table ${metadata.name}`,
            completed,
            total: expectedTasks,
          });
        }
        await queryRunner.commitTransaction();
      } catch (error) {
        if (queryRunner.isTransactionActive) {
          await queryRunner.rollbackTransaction();
        }
        throw error;
      } finally {
        await queryRunner.release();
      }

      for (
        let controllerIndex = 0;
        controllerIndex < listedControllers.length;
        controllerIndex++
      ) {
        const listed = listedControllers[controllerIndex];
        const files: TaonSudoRawMigrationFile[] = [];
        for (let fileIndex = 0; fileIndex < listed.files.length; fileIndex++) {
          assertNotCancelled();
          const object = listed.files[fileIndex];
          this.assertSafeStorageKey(object.key);
          const file = `bucket/${controllerIndex}/${fileIndex}.bin`;
          const source = await this.openBucketObject(
            context,
            listed.name,
            object.key,
          );
          let streamedBytes = 0;
          await this.writeObject(context, stagePrefix + file, async write => {
            const reader = source.getReader();
            try {
              while (true) {
                assertNotCancelled();
                const result = await reader.read();
                if (result.done) {
                  break;
                }
                await write(result.value);
                totalBytes += result.value.byteLength;
                streamedBytes += result.value.byteLength;
              }
            } finally {
              reader.releaseLock();
            }
          });
          if (streamedBytes !== object.size) {
            throw new Error(
              `Bucket object "${listed.name}/${object.key}" changed while it was being staged.`,
            );
          }
          totalFiles++;
          files.push({
            file,
            key: object.key,
            size: object.size,
            contentType: object.contentType,
            fileName: object.fileName,
            metadata: object.metadata,
          });
          completed++;
          options.onProgress({
            phase: `Staged ${listed.name}/${object.key}`,
            completed,
            total: expectedTasks,
          });
        }
        bucketControllers.push({ name: listed.name, files });
      }

      assertNotCancelled();
      if (
        !Number.isSafeInteger(totalBytes) ||
        !Number.isSafeInteger(totalFiles)
      ) {
        throw new Error(
          'Raw migration snapshot size totals exceed safe limits.',
        );
      }
      const manifest: TaonSudoRawMigrationManifest = {
        format: SNAPSHOT_FORMAT,
        version: 2,
        id,
        contextName: context.contextName,
        name: snapshotName,
        createdAt: new Date().toISOString(),
        sqlEntities,
        bucketControllers,
        totalBytes,
        totalFiles,
        includedResources: {
          tables: sqlEntities.map(entity => entity.tableName),
          buckets: bucketControllers.map(bucket => bucket.name),
        },
      };
      await this.writeObject(
        context,
        stagePrefix + 'manifest.json',
        async write => {
          await write(
            new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
          );
        },
      );
      await this.commitStage(context, stageId, id);
      try {
        await this.storeSnapshotMetadata(context, {
          snapshotId: id,
          contextName: context.contextName,
          name: snapshotName,
          createdAt: manifest.createdAt,
          totalBytes,
          totalFiles,
        });
      } catch (error) {
        const cleanupErrors: unknown[] = [];
        try {
          await this.deletePrefix(context, this.snapshotPrefix(context, id));
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
        try {
          await this.deleteSnapshotMetadata(context, id);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
        if (cleanupErrors.length) {
          throw new AggregateError(
            [error, ...cleanupErrors],
            'Snapshot metadata could not be saved and snapshot cleanup was incomplete.',
          );
        }
        throw error;
      }
      return id;
    } catch (error) {
      try {
        await this.deletePrefix(context, stagePrefix);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Raw migration snapshot creation failed and staging cleanup also failed.',
        );
      }
      throw error;
    }
    //#endregion
  }
  //#endregion

  //#region methods / delete snapshot backend
  private async deleteSnapshotBackend(
    context: EndpointContext,
    snapshotId: string,
  ): Promise<void> {
    //#region @websqlFunc
    this.assertSnapshotId(snapshotId);
    const manifest = await this.readManifest(context, snapshotId);
    if (!manifest) {
      throw new Error(`Raw migration snapshot "${snapshotId}" was not found.`);
    }
    this.assertManifest(manifest, context.contextName);
    if (manifest.id !== snapshotId) {
      throw new Error(
        'Snapshot metadata does not match its storage identifier.',
      );
    }
    const metadataRepository = this.snapshotMetadataRepository(context);
    const metadata = await metadataRepository.find({
      where: { contextName: context.contextName, snapshotId },
    });
    if (metadata.length) {
      await metadataRepository.remove(metadata);
    }
    try {
      await this.deletePrefix(
        context,
        this.snapshotPrefix(context, snapshotId),
      );
    } catch (error) {
      if (metadata.length) {
        try {
          await metadataRepository.save(metadata);
        } catch (metadataError) {
          throw new AggregateError(
            [error, metadataError],
            'Snapshot storage deletion failed and metadata restoration also failed.',
          );
        }
      }
      throw error;
    }
    //#endregion
  }
  //#endregion

  //#region methods / export snapshot backend
  private async exportSnapshotBackend(
    context: EndpointContext,
    snapshotId: string,
  ): Promise<ReadableStream<Uint8Array>> {
    //#region @websqlFunc
    this.assertSnapshotId(snapshotId);
    const manifest = await this.readManifest(context, snapshotId);
    if (!manifest) {
      throw new Error(`Raw migration snapshot "${snapshotId}" was not found.`);
    }
    this.assertManifest(manifest, context.contextName);
    let readableController:
      | TransformStreamDefaultController<Uint8Array>
      | undefined;
    const transform = new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        readableController = controller;
      },
    });
    const writer = new ZipWriter(transform.writable, {
      level: 0,
      useWebWorkers: false,
    });
    void (async () => {
      try {
        await writer.add(
          'manifest.json',
          new TextReader(JSON.stringify(manifest, null, 2)),
        );
        const prefix = this.snapshotPrefix(context, snapshotId);
        for (const entity of manifest.sqlEntities) {
          await writer.add(
            entity.file,
            await this.openObject(context, prefix + entity.file),
          );
        }
        for (const controller of manifest.bucketControllers) {
          for (const file of controller.files) {
            await writer.add(
              file.file,
              await this.openObject(context, prefix + file.file),
            );
          }
        }
        await writer.close();
      } catch (error) {
        readableController?.error(error);
      }
    })();
    return transform.readable;
    //#endregion
  }
  //#endregion

  //#region methods / import snapshot backend
  private async importSnapshotBackend(
    context: EndpointContext,
    file: TaonUploadedFile,
    name: string,
    source?: ImportSnapshotSource,
  ): Promise<TaonSudoRawMigrationSummary> {
    //#region @websqlFunc
    //#region @backendFunc
    const snapshotName = this.validateSnapshotName(name);
    let zipReader: ZipReader<unknown> | undefined;
    let fileHandle: FileHandle | undefined;
    const temporaryBucket = this.isR2Runtime()
      ? source?.r2Bucket ||
        (GlobalStorage.get('TAON_TEMP_STORAGE') as R2Bucket | undefined)
      : undefined;
    let operationError: unknown;

    if (this.isR2Runtime() && !temporaryBucket) {
      throw new Error(
        'Taon temporary R2 storage is not configured for ZIP import.',
      );
    }

    this.debugMode &&
      console.log('IMPORT 1 - start', {
        fileName: file.fileName,
        tempKeyOrPath: file.tempKeyOrPath,
        mimeType: file.mimeType,
        runtime: this.isR2Runtime() ? 'r2' : 'local',
      });

    try {
      let reader: Reader<undefined>;

      if (this.isR2Runtime()) {
        const info = await temporaryBucket!.head(file.tempKeyOrPath);

        this.debugMode &&
          console.log('IMPORT 2 - head', {
            key: file.tempKeyOrPath,
            size: info?.size,
          });

        if (!info) {
          throw new Error('Uploaded raw migration ZIP was not found.');
        }

        reader = new R2ZipRangeReader(
          temporaryBucket!,
          file.tempKeyOrPath,
          info.size,
        );

        this.debugMode && console.log('IMPORT 3 - before ZipReader');
      } else {
        const info = await fse.stat(file.tempKeyOrPath);

        this.debugMode &&
          console.log('IMPORT 2 - local file', {
            path: file.tempKeyOrPath,
            size: info.size,
          });

        // @ts-ignore
        fileHandle = await open(file.tempKeyOrPath, 'r');

        reader = new LocalZipRangeReader(fileHandle, info.size);
      }

      zipReader = new ZipReader(reader, {
        useWebWorkers: false,
      });

      this.debugMode && console.log('IMPORT 4 - before getEntries');

      const entries = await zipReader.getEntries();

      this.debugMode &&
        console.log('IMPORT 5 - entries', {
          count: entries.length,
          entries: entries.map(entry => ({
            filename: entry.filename,
            directory: entry.directory,
            compressedSize: entry.compressedSize,
            uncompressedSize: entry.uncompressedSize,
          })),
        });

      const manifestEntry = entries.find(
        (entry): entry is FileEntry =>
          !entry.directory && entry.filename === 'manifest.json',
      );

      if (!manifestEntry || manifestEntry.uncompressedSize > 10 * 1024 * 1024) {
        throw new Error('ZIP does not contain a valid raw migration manifest.');
      }

      this.debugMode &&
        console.log('IMPORT 5.1 - reading manifest', {
          compressedSize: manifestEntry.compressedSize,
          uncompressedSize: manifestEntry.uncompressedSize,
        });

      const manifestContent = await manifestEntry.getData(new TextWriter());

      const manifest = this.parseManifest(manifestContent, 'manifest.json');

      this.assertManifest(manifest);

      this.debugMode &&
        console.log('IMPORT 5.2 - manifest parsed', {
          totalBytes: manifest.totalBytes,
          totalFiles: manifest.totalFiles,
          sqlEntities: manifest.sqlEntities.length,
          bucketControllers: manifest.bucketControllers.length,
        });

      const expectedFiles = new Set<string>(['manifest.json']);

      for (const entity of manifest.sqlEntities) {
        expectedFiles.add(entity.file);
      }

      for (const controller of manifest.bucketControllers) {
        for (const bucketFile of controller.files) {
          expectedFiles.add(bucketFile.file);
        }
      }

      const archiveFiles = entries.filter(
        (entry): entry is FileEntry => !entry.directory,
      );

      if (
        archiveFiles.length !== entries.length ||
        archiveFiles.length !== expectedFiles.size ||
        new Set(archiveFiles.map(entry => entry.filename)).size !==
          archiveFiles.length ||
        archiveFiles.some(entry => !expectedFiles.has(entry.filename))
      ) {
        throw new Error(
          'ZIP contents do not match the raw migration manifest.',
        );
      }

      const dataFiles = archiveFiles.filter(
        entry => entry.filename !== 'manifest.json',
      );

      const importedBytes = dataFiles.reduce(
        (total, entry) => total + entry.uncompressedSize,
        0,
      );

      const expectedDataFiles =
        manifest.sqlEntities.length +
        manifest.bucketControllers.reduce(
          (total, controller) => total + controller.files.length,
          0,
        );

      this.debugMode &&
        console.log('IMPORT 5.3 - totals', {
          importedBytes,
          manifestTotalBytes: manifest.totalBytes,
          dataFiles: dataFiles.length,
          expectedDataFiles,
          manifestTotalFiles: manifest.totalFiles,
        });

      if (
        !Number.isSafeInteger(importedBytes) ||
        importedBytes !== manifest.totalBytes ||
        dataFiles.length !== expectedDataFiles ||
        expectedDataFiles !== manifest.totalFiles
      ) {
        throw new Error(
          'ZIP contents do not match the raw migration manifest totals.',
        );
      }

      const id = crypto.randomUUID();
      const stageId = `staging-${id}`;
      const stagePrefix = this.snapshotPrefix(context, stageId);

      const entryByName = new Map(
        archiveFiles.map(entry => [entry.filename, entry]),
      );

      this.debugMode &&
        console.log('IMPORT 5.4 - staging', {
          id,
          stageId,
          stagePrefix,
        });

      try {
        for (const entity of manifest.sqlEntities) {
          const entry = entryByName.get(entity.file)!;

          this.debugMode &&
            console.log('IMPORT 6 - before writeZipEntry', {
              filename: entity.file,
              destinationKey: stagePrefix + entity.file,
              compressedSize: entry.compressedSize,
              uncompressedSize: entry.uncompressedSize,
            });

          const startedAt = Date.now();

          try {
            await this.writeZipEntry(context, stagePrefix + entity.file, entry);
          } catch (error) {
            this.debugMode &&
              console.error('IMPORT 6 ERROR - SQL writeZipEntry failed', {
                filename: entity.file,
                compressedSize: entry.compressedSize,
                uncompressedSize: entry.uncompressedSize,
                durationMs: Date.now() - startedAt,
                error,
              });

            throw error;
          }

          this.debugMode &&
            console.log('IMPORT 7 - after writeZipEntry', {
              filename: entity.file,
              durationMs: Date.now() - startedAt,
            });
        }

        this.debugMode && console.log('IMPORT 7.1 - SQL entries finished');

        for (const controller of manifest.bucketControllers) {
          for (const bucketFile of controller.files) {
            const archiveEntry = entryByName.get(bucketFile.file);

            if (
              !archiveEntry ||
              archiveEntry.uncompressedSize !== bucketFile.size
            ) {
              throw new Error(
                `ZIP entry "${bucketFile.file}" has an unexpected size.`,
              );
            }

            this.debugMode &&
              console.log('IMPORT 7.2 - before bucket writeZipEntry', {
                filename: bucketFile.file,
                destinationKey: stagePrefix + bucketFile.file,
                compressedSize: archiveEntry.compressedSize,
                uncompressedSize: archiveEntry.uncompressedSize,
              });

            const startedAt = Date.now();

            try {
              await this.writeZipEntry(
                context,
                stagePrefix + bucketFile.file,
                archiveEntry,
              );
            } catch (error) {
              this.debugMode &&
                console.error(
                  'IMPORT 7.2 ERROR - bucket writeZipEntry failed',
                  {
                    filename: bucketFile.file,
                    compressedSize: archiveEntry.compressedSize,
                    uncompressedSize: archiveEntry.uncompressedSize,
                    durationMs: Date.now() - startedAt,
                    error,
                  },
                );

              throw error;
            }

            this.debugMode &&
              console.log('IMPORT 7.3 - after bucket writeZipEntry', {
                filename: bucketFile.file,
                durationMs: Date.now() - startedAt,
              });
          }
        }

        this.debugMode && console.log('IMPORT 8 - after bucketControllers');

        const importedManifest: TaonSudoRawMigrationManifest = {
          ...manifest,
          version: 2,
          id,
          contextName: context.contextName,
          name: snapshotName,
          createdAt: new Date().toISOString(),
        };

        this.debugMode && console.log('IMPORT 9 - writing imported manifest');

        await this.writeObject(
          context,
          stagePrefix + 'manifest.json',
          async write => {
            await write(
              new TextEncoder().encode(
                JSON.stringify(importedManifest, null, 2),
              ),
            );
          },
        );

        this.debugMode && console.log('IMPORT 10 - committing stage');

        await this.commitStage(context, stageId, id);

        this.debugMode && console.log('IMPORT 11 - stage committed');

        try {
          await this.storeSnapshotMetadata(context, {
            snapshotId: id,
            contextName: context.contextName,
            name: snapshotName,
            createdAt: importedManifest.createdAt,
            totalBytes: importedManifest.totalBytes,
            totalFiles: importedManifest.totalFiles,
          });

          this.debugMode && console.log('IMPORT 12 - metadata stored');
        } catch (error) {
          this.debugMode &&
            console.error('IMPORT 12 ERROR - metadata failed', error);

          const cleanupErrors: unknown[] = [];

          try {
            await this.deletePrefix(context, this.snapshotPrefix(context, id));
          } catch (cleanupError) {
            this.debugMode &&
              console.error('IMPORT 12 cleanup snapshot failed', cleanupError);

            cleanupErrors.push(cleanupError);
          }

          try {
            await this.deleteSnapshotMetadata(context, id);
          } catch (cleanupError) {
            this.debugMode &&
              console.error('IMPORT 12 cleanup metadata failed', cleanupError);

            cleanupErrors.push(cleanupError);
          }

          if (cleanupErrors.length) {
            throw new AggregateError(
              [error, ...cleanupErrors],
              'Imported snapshot metadata could not be saved and cleanup was incomplete.',
            );
          }

          throw error;
        }

        this.debugMode &&
          console.log('IMPORT 13 - SUCCESS', {
            id,
            name: snapshotName,
            totalBytes: importedManifest.totalBytes,
            totalFiles: importedManifest.totalFiles,
          });

        return {
          id,
          contextName: context.contextName,
          name: snapshotName,
          createdAt: importedManifest.createdAt,
          totalBytes: importedManifest.totalBytes,
          totalFiles: importedManifest.totalFiles,
        };
      } catch (error) {
        this.debugMode && console.error('IMPORT STAGING ERROR', error);

        try {
          this.debugMode &&
            console.log('IMPORT STAGING - deleting stage', stagePrefix);

          await this.deletePrefix(context, stagePrefix);

          this.debugMode && console.log('IMPORT STAGING - stage deleted');
        } catch (cleanupError) {
          this.debugMode &&
            console.error('IMPORT STAGING CLEANUP ERROR', cleanupError);

          throw new AggregateError(
            [error, cleanupError],
            'Raw migration ZIP import failed and staging cleanup also failed.',
          );
        }

        throw error;
      }
    } catch (error) {
      operationError = error;

      this.debugMode && console.error('IMPORT MAIN ERROR', error);

      if (error instanceof AggregateError) {
        console.error('IMPORT MAIN ERROR - AggregateError', error.errors);
      }

      throw error;
    } finally {
      this.debugMode && console.log('IMPORT FINALLY - starting cleanup');

      const cleanupErrors: unknown[] = [];

      try {
        await zipReader?.close();

        this.debugMode && console.log('IMPORT FINALLY - zipReader closed');
      } catch (error) {
        this.debugMode &&
          console.error('IMPORT FINALLY - zipReader close failed', error);

        cleanupErrors.push(error);
      }

      try {
        await fileHandle?.close();

        this.debugMode && console.log('IMPORT FINALLY - fileHandle closed');
      } catch (error) {
        this.debugMode &&
          console.error('IMPORT FINALLY - fileHandle close failed', error);

        cleanupErrors.push(error);
      }

      try {
        if (source?.cleanup) {
          await source.cleanup();
        } else if (temporaryBucket) {
          this.debugMode &&
            console.log(
              'IMPORT FINALLY - deleting temporary R2 object',
              file.tempKeyOrPath,
            );

          await temporaryBucket.delete(file.tempKeyOrPath);

          this.debugMode &&
            console.log('IMPORT FINALLY - temporary R2 object deleted');
        } else {
          this.debugMode &&
            console.log(
              'IMPORT FINALLY - deleting temporary local file',
              file.tempKeyOrPath,
            );

          await fse.remove(file.tempKeyOrPath);

          this.debugMode &&
            console.log('IMPORT FINALLY - temporary local file deleted');
        }
      } catch (error) {
        this.debugMode &&
          console.error(
            'IMPORT FINALLY - temporary file cleanup failed',
            error,
          );

        cleanupErrors.push(error);
      }

      if (cleanupErrors.length) {
        this.debugMode &&
          console.error('IMPORT FINALLY - cleanup errors', cleanupErrors);

        if (operationError) {
          throw new AggregateError(
            [operationError, ...cleanupErrors],
            'Raw migration ZIP import failed and temporary-file cleanup was incomplete.',
          );
        }

        throw new AggregateError(
          cleanupErrors,
          'Raw migration ZIP import completed, but temporary-file cleanup was incomplete.',
        );
      }

      this.debugMode && console.log('IMPORT FINALLY - cleanup finished');
    }

    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / write zip entry
  private async writeZipEntry(
    context: EndpointContext,
    destinationKey: string,
    entry: FileEntry,
  ): Promise<void> {
    //#region @websqlFunc
    //#region @backendFunc

    this.debugMode &&
      console.log('writeZipEntry START', {
        filename: entry.filename,
        destinationKey,
        compressedSize: entry.compressedSize,
        uncompressedSize: entry.uncompressedSize,
        runtime: this.isR2Runtime() ? 'r2' : 'local',
      });

    //#region @cjsRemove
    if (this.isR2Runtime()) {
      const bucket = this.getR2Bucket(context);

      // Special handling for empty ZIP entries.
      if (entry.uncompressedSize === 0) {
        this.debugMode &&
          console.log('writeZipEntry EMPTY', {
            filename: entry.filename,
            destinationKey,
          });

        try {
          const result = await bucket.put(destinationKey, new Uint8Array(0));

          if (!result) {
            throw new Error(
              `Could not stage empty ZIP entry "${entry.filename}".`,
            );
          }

          this.debugMode &&
            console.log('writeZipEntry EMPTY DONE', {
              filename: entry.filename,
            });

          return;
        } catch (error) {
          this.debugMode &&
            console.error('writeZipEntry EMPTY FAILED', {
              filename: entry.filename,
              destinationKey,
              error,
            });

          throw error;
        }
      }

      this.debugMode &&
        console.log('writeZipEntry creating FixedLengthStream', {
          filename: entry.filename,
          expectedLength: entry.uncompressedSize,
        });

      const stream = new FixedLengthStream(entry.uncompressedSize);

      this.debugMode &&
        console.log('writeZipEntry starting R2 upload', {
          filename: entry.filename,
          destinationKey,
        });

      const uploadPromise = bucket.put(destinationKey, stream.readable as any);

      this.debugMode &&
        console.log('writeZipEntry starting ZIP extraction', {
          filename: entry.filename,
        });

      const extractPromise = entry.getData(stream.writable);

      try {
        this.debugMode &&
          console.log('writeZipEntry awaiting Promise.all', {
            filename: entry.filename,
          });

        const [extractResult, uploadResult] = await Promise.all([
          extractPromise,
          uploadPromise,
        ]);

        this.debugMode &&
          console.log('writeZipEntry Promise.all DONE', {
            filename: entry.filename,
            extractResult:
              extractResult === undefined ? 'undefined' : typeof extractResult,
            uploadResult: !!uploadResult,
          });

        if (!uploadResult) {
          throw new Error(`Could not stage ZIP entry "${entry.filename}".`);
        }

        this.debugMode &&
          console.log('writeZipEntry DONE', {
            filename: entry.filename,
            destinationKey,
            bytes: entry.uncompressedSize,
          });

        return;
      } catch (error) {
        //
        // IMPORTANT:
        // Log the ORIGINAL error before doing any cleanup.
        //
        this.debugMode &&
          console.error('writeZipEntry ORIGINAL ERROR', {
            filename: entry.filename,
            destinationKey,
            compressedSize: entry.compressedSize,
            uncompressedSize: entry.uncompressedSize,
            error,
          });

        const cleanupErrors: unknown[] = [];

        try {
          this.debugMode &&
            console.log('writeZipEntry aborting writable', {
              filename: entry.filename,
            });

          await stream.writable.abort(error);

          this.debugMode &&
            console.log('writeZipEntry writable aborted', {
              filename: entry.filename,
            });
        } catch (cleanupError) {
          this.debugMode &&
            console.error('writeZipEntry ABORT ERROR', {
              filename: entry.filename,
              cleanupError,
            });

          cleanupErrors.push(cleanupError);
        }

        try {
          this.debugMode &&
            console.log('writeZipEntry awaiting upload after error', {
              filename: entry.filename,
            });

          await uploadPromise;

          this.debugMode &&
            console.log('writeZipEntry upload settled after error', {
              filename: entry.filename,
            });
        } catch (cleanupError) {
          this.debugMode &&
            console.error('writeZipEntry UPLOAD ERROR', {
              filename: entry.filename,
              cleanupError,
            });

          if (cleanupError !== error) {
            cleanupErrors.push(cleanupError);
          }
        }

        if (cleanupErrors.length) {
          this.debugMode &&
            console.error('writeZipEntry CLEANUP ERRORS', {
              filename: entry.filename,
              originalError: error,
              cleanupErrors,
            });
        }

        //
        // DEBUGGING:
        // Keep the ORIGINAL exception visible.
        //
        throw error;
      }
    }
    //#endregion

    //#region @esmRemove
    const destinationPath = this.localObjectPath(context, destinationKey);

    this.debugMode &&
      console.log('writeZipEntry LOCAL START', {
        filename: entry.filename,
        destinationPath,
        uncompressedSize: entry.uncompressedSize,
      });

    await fse.ensureDir(path.dirname(destinationPath));

    await entry.getData(Writable.toWeb(fse.createWriteStream(destinationPath)));

    this.debugMode &&
      console.log('writeZipEntry LOCAL DONE', {
        filename: entry.filename,
        destinationPath,
      });
    //#endregion

    return void 0 as any;
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / restore snapshot backend
  private async restoreSnapshotBackend(
    context: EndpointContext,
    snapshotId: string,
    options: RestoreOptions,
  ): Promise<void> {
    //#region @websqlFunc
    this.requireSqlConnection(context);
    this.assertSnapshotId(snapshotId);
    const manifest = await this.readManifest(context, snapshotId);
    if (!manifest) {
      throw new Error(`Raw migration snapshot "${snapshotId}" was not found.`);
    }
    this.assertManifest(manifest, context.contextName);
    const report = await analyzeRestoreBackend.call(
      this,
      context,
      snapshotId,
      options.clearAllData === true,
    );
    if (options.plan !== undefined && !isRestorePlanShape(options.plan)) {
      throw new Error(
        'Restore plan validation failed: [INVALID_FORMAT] The restore plan format is invalid.',
      );
    }
    const plan = options.plan || report.suggestedPlan;
    const validation = validatePlan.call(this, report, plan);
    if (!validation.valid) {
      throw new Error(
        `Restore plan validation failed: ${validation.errors
          .map(issue => `[${issue.code}] ${issue.message}`)
          .join(' ')}`,
      );
    }
    const clearAllData = plan.clearAllData;
    const currentEntities = context.connection!.entityMetadatas.filter(item =>
      TaonSudoUtils.isRawMigrationSqlEntityIncluded(item.name, item.tableName),
    );
    const selectedEntities = plan.entities
      .filter(mapping => mapping.selected)
      .map(mapping => ({
        mapping,
        source: manifest.sqlEntities.find(
          entity => entity.tableName === mapping.sourceTableName,
        )!,
        destination: currentEntities.find(
          entity => entity.tableName === mapping.destinationTableName,
        )!,
      }));
    const orderedEntities =
      this.orderMappedEntitiesForRestore(selectedEntities);
    const selectedBuckets = manifest.bucketControllers.filter(controller =>
      plan.bucketControllers.includes(controller.name),
    );
    const bucketControllers = this.getIncludedBucketControllers(context).filter(
      controller => plan.bucketControllers.includes(controller.name),
    );
    for (const bucketController of selectedBuckets) {
      for (const file of bucketController.files) {
        this.assertSafeStorageKey(file.key);
        await this.assertObjectExists(
          context,
          this.snapshotPrefix(context, snapshotId) + file.file,
        );
      }
    }
    for (const entity of selectedEntities) {
      await this.assertObjectExists(
        context,
        this.snapshotPrefix(context, snapshotId) + entity.source.file,
      );
    }
    const backupPrefix = this.snapshotPrefix(
      context,
      `rollback-${options.jobId}`,
    );
    const backups: BucketBackup[] = [];
    const queryRunner = context.connection!.createQueryRunner();
    let bucketChangesStarted = false;
    let preserveBackups = false;
    let operationError: unknown;

    try {
      options.onProgress({
        phase: 'Staging current bucket objects for rollback',
        completed: 0,
        total: selectedBuckets.length,
      });
      for (const [index, item] of bucketControllers.entries()) {
        const classFn = context.getClassFunByClassName(item.name);
        const controller = classFn
          ? (context.getInstanceBy(classFn as any) as
              | TaonBaseStorageController
              | undefined)
          : undefined;
        if (!controller) {
          throw new Error(`Storage controller "${item.name}" is unavailable.`);
        }
        const files = await this.listBucketFiles(controller);
        backups.push({ controllerName: item.name, files });

        for (const [fileIndex, file] of files.entries()) {
          const source = await this.openBucketObject(
            context,
            item.name,
            file.key,
          );
          let backupBytes = 0;
          await this.writeObject(
            context,
            `${backupPrefix}bucket/${index}/${fileIndex}.bin`,
            async write => {
              const reader = source.getReader();
              try {
                while (true) {
                  const result = await reader.read();
                  if (result.done) {
                    break;
                  }
                  await write(result.value);
                  backupBytes += result.value.byteLength;
                }
              } finally {
                reader.releaseLock();
              }
            },
          );
          if (backupBytes !== file.size) {
            throw new Error(
              `Bucket object "${item.name}/${file.key}" changed while rollback data was being staged.`,
            );
          }
        }
        options.onProgress({
          phase: `Staged current bucket ${item.name}`,
          completed: index + 1,
          total: selectedBuckets.length,
        });
      }

      await queryRunner.connect();
      await queryRunner.startTransaction();
      const repositoryByName = new Map<
        string,
        Repository<Record<string, unknown>>
      >();

      for (const entity of orderedEntities) {
        const repoForEntity = queryRunner.manager.getRepository(
          entity.destination.target,
        ) as Repository<Record<string, unknown>>;

        if (!repoForEntity) {
          throw new Error(
            `No repository is available for "${entity.destination.tableName}".`,
          );
        }

        repositoryByName.set(entity.destination.tableName, repoForEntity);
      }

      if (clearAllData) {
        for (const entity of [...orderedEntities].reverse()) {
          options.onProgress({
            phase: `Clearing SQL table ${entity.destination.tableName}`,
          });
          await repositoryByName
            .get(entity.destination.tableName)!
            .createQueryBuilder()
            .delete()
            .execute();
        }

        bucketChangesStarted = true;
        for (const bucketController of bucketControllers) {
          const controller = this.getStorageController(
            context,
            bucketController.name,
          );
          const existing = await this.listBucketFiles(controller);
          for (const file of existing) {
            const deleted = await controller.delete(file.key)();
            if (!deleted) {
              throw new Error(
                `Could not clear bucket data; "${bucketController.name}/${file.key}" disappeared.`,
              );
            }
          }
          options.onProgress({
            phase: `Cleared bucket ${bucketController.name}`,
          });
        }
      }
      for (const [index, entity] of orderedEntities.entries()) {
        options.onProgress({
          phase: `${clearAllData ? 'Restoring' : 'Overlaying'} SQL table ${entity.destination.tableName}`,
          completed: index,
          total: orderedEntities.length + selectedBuckets.length,
        });
        await this.restoreRows(
          context,
          this.snapshotPrefix(context, snapshotId) + entity.source.file,
          entity.source,
          entity.mapping,
          repositoryByName.get(entity.destination.tableName)!,
          queryRunner,
          clearAllData,
        );
      }

      if (!clearAllData) {
        bucketChangesStarted = true;
      }
      for (const [index, bucketController] of selectedBuckets.entries()) {
        for (const file of bucketController.files) {
          await this.restoreBucketFile(
            context,
            bucketController.name,
            this.snapshotPrefix(context, snapshotId) + file.file,
            file,
          );
        }
        options.onProgress({
          phase: `${clearAllData ? 'Restored' : 'Overlayed'} bucket ${bucketController.name}`,
          completed: orderedEntities.length + index + 1,
          total: orderedEntities.length + selectedBuckets.length,
        });
      }
      await queryRunner.commitTransaction();
    } catch (error) {
      operationError = error;
      const failures: unknown[] = [error];
      if (queryRunner.isTransactionActive) {
        try {
          await queryRunner.rollbackTransaction();
        } catch (rollbackError) {
          failures.push(rollbackError);
        }
      }
      if (bucketChangesStarted) {
        try {
          await this.restoreBucketBackups(
            context,
            backups,
            backupPrefix,
            clearAllData,
          );
        } catch (rollbackError) {
          preserveBackups = true;
          failures.push(rollbackError);
        }
      }
      if (failures.length > 1) {
        operationError = new AggregateError(
          failures,
          preserveBackups
            ? `Raw migration restore failed; rollback encountered additional errors. Rollback data was retained at "${backupPrefix}".`
            : 'Raw migration restore failed; rollback encountered additional errors.',
        );
      }
      throw operationError;
    } finally {
      const cleanupErrors: unknown[] = [];
      try {
        await queryRunner.release();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (!preserveBackups) {
        try {
          await this.deletePrefix(context, backupPrefix);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (operationError) {
        options.onProgress({
          phase: 'Restore failed; changes were rolled back where possible',
        });
      }
      if (cleanupErrors.length) {
        if (operationError) {
          throw new AggregateError(
            [operationError, ...cleanupErrors],
            'Raw migration restore failed and cleanup was incomplete.',
          );
        }
        throw new AggregateError(
          cleanupErrors,
          'Raw migration restore succeeded, but cleanup was incomplete.',
        );
      }
    }
    options.onProgress({
      phase: 'Restore completed',
      completed: orderedEntities.length + selectedBuckets.length,
      total: orderedEntities.length + selectedBuckets.length,
    });
    //#endregion
  }
  //#endregion

  //#region methods / generated restore values
  private randomInteger(min: number, max: number): number {
    //#region @websqlFunc
    const lower = BigInt(min);
    const range = BigInt(max) - lower + 1n;
    const twoTo64 = 1n << 64n;
    const limit = twoTo64 - (twoTo64 % range);
    const sample = new Uint32Array(2);
    let value: bigint;
    do {
      crypto.getRandomValues(sample);
      value = (BigInt(sample[0]) << 32n) | BigInt(sample[1]);
    } while (value >= limit);
    return Number(lower + (value % range));
    //#endregion
  }

  private generateUuidV4(): string {
    //#region @websqlFunc
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0'));
    return [
      hex.slice(0, 4).join(''),
      hex.slice(4, 6).join(''),
      hex.slice(6, 8).join(''),
      hex.slice(8, 10).join(''),
      hex.slice(10).join(''),
    ].join('-');
    //#endregion
  }

  private async generateColumnHash(
    mapping: Extract<
      TaonSudoRawMigrationColumnValueMapping,
      { strategy: 'hash' }
    >,
    row: Record<string, unknown>,
  ): Promise<string> {
    //#region @websqlFunc
    let source: Uint8Array;
    if (mapping.mode === 'random') {
      source = crypto.getRandomValues(new Uint8Array(32));
    } else {
      const values = (mapping.sourceColumns || []).map(column => {
        if (!Object.prototype.hasOwnProperty.call(row, column)) {
          throw new Error(
            `Hash source column "${column}" is missing from a snapshot row.`,
          );
        }
        return [column, encodeRawValue(decodeRawValue(row[column]))];
      });
      source = new TextEncoder().encode(JSON.stringify(values));
    }
    const digest = await crypto.subtle.digest('SHA-256', source as any);
    return Array.from(new Uint8Array(digest), byte =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    //#endregion
  }
  //#endregion

  //#region methods / restore rows
  private async restoreRows(
    context: EndpointContext,
    storageKey: string,
    entity: TaonSudoRawMigrationEntity,
    mapping: TaonSudoRawMigrationEntityMapping,
    repository: Repository<Record<string, unknown>>,
    queryRunner: QueryRunner,
    clearAllData: boolean,
  ): Promise<void> {
    //#region @websqlFunc
    const connection = context.connection!;
    const metadata = repository.metadata;
    const driver = connection.driver;

    const tableName = driver.escape(metadata.tableName);

    const columnsByDatabaseName = new Map(
      metadata.columns.map(column => [column.databaseName, column]),
    );

    const mappingsBySource = new Map(
      mapping.columns.map(column => [
        column.sourceColumn,
        column.destinationColumn,
      ]),
    );
    const mappedPrimaryColumns = new Set(
      mapping.columns
        .map(column => column.destinationColumn)
        .filter((name): name is string => name !== null),
    );
    const columnValuesByDestination = new Map(
      (mapping.columnValues || []).map(value => [
        value.destinationColumn,
        value,
      ]),
    );
    const uniqueConstraints = [
      metadata.primaryColumns.map(column => column.databaseName),
      ...this.uniqueColumnGroups(metadata),
    ].filter(columns => columns.length > 0);
    const sequenceIndexes = new Map<string, number>();

    const insertBatch = async (
      batch: Record<string, unknown>[],
    ): Promise<void> => {
      if (!batch.length) {
        return;
      }

      for (const row of batch) {
        const columnNames = Object.keys(row);

        if (!columnNames.length) {
          continue;
        }

        if (!clearAllData) {
          const primaryColumns = metadata.primaryColumns;

          const hasCompletePrimaryKey =
            primaryColumns.length > 0 &&
            primaryColumns.every(
              column =>
                mappedPrimaryColumns.has(column.databaseName) &&
                Object.prototype.hasOwnProperty.call(row, column.databaseName),
            );

          if (hasCompletePrimaryKey) {
            const where = primaryColumns
              .map(column => `${driver.escape(column.databaseName)} = ?`)
              .join(' AND ');

            const params = primaryColumns.map(
              column => row[column.databaseName],
            );

            await queryRunner.query(
              `DELETE FROM ${tableName} WHERE ${where}`,
              params,
            );
          }
        }

        for (const [
          destinationColumn,
          valueMapping,
        ] of columnValuesByDestination) {
          if (
            !hasColumnValueStrategy(valueMapping) ||
            !uniqueConstraints.some(
              constraint =>
                constraint.includes(destinationColumn) &&
                constraint.every(column =>
                  Object.prototype.hasOwnProperty.call(row, column),
                ),
            )
          ) {
            continue;
          }

          const applicableConstraints = uniqueConstraints.filter(
            constraint =>
              constraint.includes(destinationColumn) &&
              constraint.every(column =>
                Object.prototype.hasOwnProperty.call(row, column),
              ),
          );

          let retries = 0;
          while (true) {
            let conflict = false;
            for (const constraint of applicableConstraints) {
              const constraintValues = constraint.map(column => row[column]);
              if (constraintValues.some(value => value === null)) {
                continue;
              }

              const where = constraint
                .map(column => `${driver.escape(column)} = ?`)
                .join(' AND ');

              const matches = await queryRunner.query(
                `SELECT 1 FROM ${tableName} WHERE ${where} LIMIT 1`,
                constraintValues,
              );

              if (Array.isArray(matches) && matches.length > 0) {
                conflict = true;
                break;
              }
            }

            if (!conflict) {
              break;
            }

            if (
              valueMapping.strategy !== 'sequential' ||
              typeof valueMapping.step !== 'number' ||
              retries >= 1000
            ) {
              throw new Error(
                `Generated value for unique column "${metadata.tableName}.${destinationColumn}" conflicts with existing data. The restore was rolled back.`,
              );
            }

            const next = Number(row[destinationColumn]) + valueMapping.step;
            if (!Number.isFinite(next)) {
              throw new Error(
                `Sequential value overflow for "${metadata.tableName}.${destinationColumn}".`,
              );
            }

            const destinationMetadata =
              columnsByDatabaseName.get(destinationColumn);

            row[destinationColumn] =
              destinationMetadata &&
              sqlTypeFamily(String(destinationMetadata.type)) === 'string'
                ? String(next)
                : next;
            retries++;
          }
        }

        const escapedColumns = columnNames
          .map(column => driver.escape(column))
          .join(', ');

        const placeholders = columnNames.map(() => '?').join(', ');

        const values = columnNames.map(column => row[column]);

        await queryRunner.query(
          `
          INSERT INTO ${tableName}
          (${escapedColumns})
          VALUES (${placeholders})
        `,
          values,
        );
      }
    };

    let batch: Record<string, unknown>[] = [];

    await this.forEachLine(context, storageKey, async line => {
      if (!line.trim()) {
        return;
      }

      const parsed: unknown = JSON.parse(line);

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid row data in snapshot table "${entity.name}".`);
      }

      const row: Record<string, unknown> = {};

      for (const [key, value] of Object.entries(parsed)) {
        if (!mappingsBySource.has(key)) {
          throw new Error(
            `Unexpected column "${key}" in snapshot table "${entity.name}".`,
          );
        }

        const destinationName = mappingsBySource.get(key);
        if (destinationName === null || destinationName === undefined) {
          continue;
        }

        const column = columnsByDatabaseName.get(destinationName);

        if (!column) {
          throw new Error(
            `Unknown database column "${destinationName}" in destination table "${metadata.tableName}".`,
          );
        }

        row[column.databaseName] = decodeRawValue(value);
      }

      for (const valueMapping of mapping.columnValues || []) {
        if (!hasColumnValueStrategy(valueMapping)) {
          continue;
        }

        const column = columnsByDatabaseName.get(
          valueMapping.destinationColumn,
        );

        if (!column) {
          throw new Error(
            `Unknown database column "${valueMapping.destinationColumn}" in destination table "${metadata.tableName}".`,
          );
        }

        switch (valueMapping.strategy) {
          case 'set-null':
            row[column.databaseName] = null;
            break;
          case 'database-default':
            break;
          case 'constant':
            if (valueMapping.value === undefined) {
              throw new Error(
                `No constant value is configured for "${metadata.tableName}.${column.databaseName}".`,
              );
            }

            row[column.databaseName] =
              sqlTypeFamily(String(column.type)) === 'string'
                ? String(valueMapping.value)
                : sqlTypeFamily(String(column.type)) === 'date'
                  ? new Date(String(valueMapping.value))
                  : valueMapping.value;
            break;
          case 'sequential': {
            if (
              typeof valueMapping.start !== 'number' ||
              typeof valueMapping.step !== 'number'
            ) {
              throw new Error(
                `Sequential values are not configured for "${metadata.tableName}.${column.databaseName}".`,
              );
            }

            const index = sequenceIndexes.get(column.databaseName) || 0;
            const generated = valueMapping.start + index * valueMapping.step;
            if (!Number.isFinite(generated)) {
              throw new Error(
                `Sequential value overflow for "${metadata.tableName}.${column.databaseName}".`,
              );
            }

            row[column.databaseName] =
              sqlTypeFamily(String(column.type)) === 'string'
                ? String(generated)
                : generated;
            sequenceIndexes.set(column.databaseName, index + 1);
            break;
          }
          case 'random': {
            if (
              typeof valueMapping.min !== 'number' ||
              typeof valueMapping.max !== 'number'
            ) {
              throw new Error(
                `Random number range is not configured for "${metadata.tableName}.${column.databaseName}".`,
              );
            }

            const generated = this.randomInteger(
              valueMapping.min,
              valueMapping.max,
            );

            row[column.databaseName] =
              sqlTypeFamily(String(column.type)) === 'string'
                ? String(generated)
                : generated;
            break;
          }
          case 'uuid':
            row[column.databaseName] = this.generateUuidV4();
            break;
          case 'hash':
            row[column.databaseName] = await this.generateColumnHash(
              valueMapping,
              parsed as Record<string, unknown>,
            );
            break;
          case 'current-timestamp':
            row[column.databaseName] = new Date();
            break;
          case 'copy':
            if (
              !valueMapping.sourceColumn ||
              !Object.prototype.hasOwnProperty.call(
                parsed,
                valueMapping.sourceColumn,
              )
            ) {
              throw new Error(
                `Source value "${valueMapping.sourceColumn || ''}" is missing for "${metadata.tableName}.${column.databaseName}".`,
              );
            }

            row[column.databaseName] = decodeRawValue(
              parsed[valueMapping.sourceColumn],
            );
            break;
        }
      }

      batch.push(row);

      if (batch.length >= ROW_BATCH_SIZE) {
        await insertBatch(batch);
        batch = [];
      }
    });

    if (batch.length) {
      await insertBatch(batch);
    }
    //#endregion
  }
  //#endregion

  //#region methods / restore bucket file
  private async restoreBucketFile(
    context: EndpointContext,
    controllerName: string,
    objectKey: string,
    file: TaonSudoRawMigrationFile,
  ): Promise<void> {
    //#region @websqlFunc
    //#region @backendFunc
    const source = await this.openObject(context, objectKey);
    //#region @cjsRemove
    if (this.isR2Runtime()) {
      const bucket = this.getR2Bucket(context);
      const result = await bucket.put(
        this.bucketObjectKey(controllerName, file.key),
        source as any,
        {
          httpMetadata: { contentType: file.contentType },
          customMetadata: {
            ...(file.metadata || {}),
            ...(file.fileName ? { fileName: file.fileName } : {}),
          },
        },
      );
      if (!result) {
        throw new Error(
          `Failed to restore bucket object "${controllerName}/${file.key}".`,
        );
      }
      if (result.size !== file.size) {
        throw new Error(
          `Restored bucket object "${controllerName}/${file.key}" has an unexpected size.`,
        );
      }
      return;
    }
    //#endregion
    //#region @esmRemove
    const destination = this.localBucketObjectPath(
      context,
      controllerName,
      file.key,
    );
    await fse.ensureDir(path.dirname(destination));
    await pipeline(
      Readable.fromWeb(source as any),
      fse.createWriteStream(destination),
    );
    const stat = await fse.stat(destination);
    if (stat.size !== file.size) {
      throw new Error(
        `Restored bucket object "${controllerName}/${file.key}" has an unexpected size.`,
      );
    }
    await fse.writeFile(
      `${destination}.taon-meta.json`,
      JSON.stringify({
        fileName: file.fileName,
        contentType: file.contentType,
        metadata: file.metadata,
      }),
      'utf8',
    );
    //#endregion

    return void 0 as any;
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / restore bucket backups
  private async restoreBucketBackups(
    context: EndpointContext,
    backups: BucketBackup[],
    backupPrefix: string,
    clearAllData: boolean,
  ): Promise<void> {
    //#region @websqlFunc
    for (const backup of backups) {
      const controller = this.getStorageController(
        context,
        backup.controllerName,
      );
      const current = await this.listBucketFiles(controller);
      const originalKeys = new Set(backup.files.map(file => file.key));
      for (const file of current) {
        if (!clearAllData && originalKeys.has(file.key)) {
          continue;
        }
        const deleted = await controller.delete(file.key)();
        if (!deleted) {
          throw new Error(
            `Could not restore bucket backup; "${backup.controllerName}/${file.key}" disappeared.`,
          );
        }
      }
      for (const [index, file] of backup.files.entries()) {
        await this.restoreBucketFile(
          context,
          backup.controllerName,
          `${backupPrefix}bucket/${backups.indexOf(backup)}/${index}.bin`,
          {
            file: `bucket/${backups.indexOf(backup)}/${index}.bin`,
            key: file.key,
            size: file.size,
            contentType: file.contentType,
            fileName: file.fileName,
            metadata: file.metadata,
          },
        );
      }
    }
    //#endregion
  }
  //#endregion

  //#region methods / commit stage
  private async commitStage(
    context: EndpointContext,
    stageId: string,
    snapshotId: string,
  ): Promise<void> {
    //#region @websqlFunc
    const stagePrefix = this.snapshotPrefix(context, stageId);
    const finalPrefix = this.snapshotPrefix(context, snapshotId);
    if (!this.isR2Runtime()) {
      await fse.ensureDir(
        path.dirname(this.localSnapshotDirectory(context, snapshotId)),
      );
      await fse.move(
        this.localSnapshotDirectory(context, stageId),
        this.localSnapshotDirectory(context, snapshotId),
        { overwrite: false },
      );
      return;
    }

    const bucket = this.getR2Bucket(context);
    try {
      const stagedObjects = await this.listR2Keys(bucket, stagePrefix);
      const ordered = stagedObjects.sort((a, b) => {
        if (a.endsWith('manifest.json')) return 1;
        if (b.endsWith('manifest.json')) return -1;
        return a.localeCompare(b);
      });
      for (const key of ordered) {
        const source = await bucket.get(key);
        if (!source) {
          throw new Error(`Staged snapshot object disappeared: "${key}".`);
        }
        const destinationKey = finalPrefix + key.slice(stagePrefix.length);
        const result = await bucket.put(destinationKey, source.body as any);
        if (!result) {
          throw new Error(`Could not commit staged snapshot object "${key}".`);
        }
      }
      await this.deletePrefix(context, stagePrefix);
    } catch (error) {
      try {
        await this.deletePrefix(context, finalPrefix);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Raw migration snapshot commit failed and final-stage cleanup also failed.',
        );
      }
      throw error;
    }
    //#endregion
  }
  //#endregion

  //#region methods / read manifest
  async readManifest(
    context: EndpointContext,
    snapshotId: string,
  ): Promise<TaonSudoRawMigrationManifest | undefined> {
    //#region @websqlFunc
    this.assertSnapshotId(snapshotId);
    const manifestKey =
      this.snapshotPrefix(context, snapshotId) + 'manifest.json';
    if (this.isR2Runtime()) {
      const object = await this.getR2Bucket(context).get(manifestKey);
      if (!object) {
        return undefined;
      }
      return this.parseManifest(await object.text(), manifestKey);
    }
    try {
      const content = await fse.readFile(
        this.localSnapshotObjectPath(context, snapshotId, 'manifest.json'),
        'utf8',
      );
      return this.parseManifest(content, manifestKey);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    //#endregion
  }
  //#endregion

  //#region methods / parse manifest
  private parseManifest(
    content: string,
    manifestKey: string,
  ): TaonSudoRawMigrationManifest {
    //#region @websqlFunc
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new Error(`Invalid raw migration manifest "${manifestKey}".`, {
        cause: error,
      });
    }
    if (!this.isManifest(parsed)) {
      throw new Error(`Invalid raw migration manifest "${manifestKey}".`);
    }
    if (parsed.version === 1) {
      return {
        ...parsed,
        version: 2,
        name:
          typeof parsed.name === 'string' && parsed.name.trim()
            ? parsed.name.trim()
            : `Snapshot ${parsed.id.slice(0, 8)}`,
      };
    }
    return parsed;
    //#endregion
  }
  //#endregion

  //#region methods / assert manifest
  assertManifest(
    manifest: TaonSudoRawMigrationManifest,
    expectedContextName?: string,
  ): void {
    //#region @websqlFunc
    if (
      manifest.format !== SNAPSHOT_FORMAT ||
      manifest.version !== 2 ||
      (expectedContextName !== undefined &&
        manifest.contextName !== expectedContextName) ||
      !this.isSnapshotId(manifest.id) ||
      !this.isValidSnapshotName(manifest.name) ||
      !Number.isFinite(Date.parse(manifest.createdAt)) ||
      !Array.isArray(manifest.sqlEntities) ||
      !Array.isArray(manifest.bucketControllers)
    ) {
      throw new Error('Snapshot manifest is invalid for this context.');
    }
    if (manifest.totalBytes < 0 || manifest.totalFiles < 0) {
      throw new Error('Snapshot manifest has invalid size totals.');
    }
    const paths = new Set<string>(['manifest.json']);
    const entityNames = new Set<string>();
    const tableNames = new Set<string>();
    for (const entity of manifest.sqlEntities) {
      if (
        !entity ||
        typeof entity.name !== 'string' ||
        !entity.name ||
        entityNames.has(entity.name) ||
        typeof entity.tableName !== 'string' ||
        !entity.tableName ||
        tableNames.has(entity.tableName) ||
        typeof entity.file !== 'string' ||
        !this.isRelativeSnapshotFile(entity.file) ||
        !Array.isArray(entity.columns) ||
        entity.columns.some(column => typeof column !== 'string') ||
        new Set(entity.columns).size !== entity.columns.length ||
        (entity.columnMetadata !== undefined &&
          (!Array.isArray(entity.columnMetadata) ||
            entity.columnMetadata.length !== entity.columns.length ||
            entity.columnMetadata.some(
              column =>
                !column ||
                typeof column.databaseName !== 'string' ||
                !column.databaseName ||
                (column.propertyPath !== undefined &&
                  typeof column.propertyPath !== 'string') ||
                (column.type !== undefined &&
                  typeof column.type !== 'string') ||
                (column.primary !== undefined &&
                  typeof column.primary !== 'boolean') ||
                (column.nullable !== undefined &&
                  typeof column.nullable !== 'boolean') ||
                (column.generated !== undefined &&
                  typeof column.generated !== 'boolean') ||
                (column.default !== undefined &&
                  typeof column.default !== 'string'),
            ) ||
            new Set(entity.columnMetadata.map(column => column.databaseName))
              .size !== entity.columnMetadata.length)) ||
        (entity.foreignKeys !== undefined &&
          (!Array.isArray(entity.foreignKeys) ||
            entity.foreignKeys.some(
              foreignKey =>
                !foreignKey ||
                !Array.isArray(foreignKey.columns) ||
                foreignKey.columns.some(column => typeof column !== 'string') ||
                typeof foreignKey.referencedTableName !== 'string' ||
                !foreignKey.referencedTableName ||
                !Array.isArray(foreignKey.referencedColumns) ||
                foreignKey.referencedColumns.some(
                  column => typeof column !== 'string',
                ) ||
                foreignKey.columns.length !==
                  foreignKey.referencedColumns.length,
            ))) ||
        paths.has(entity.file)
      ) {
        throw new Error('Snapshot contains invalid SQL entity metadata.');
      }
      entityNames.add(entity.name);
      tableNames.add(entity.tableName);
      paths.add(entity.file);
      if (
        !TaonSudoUtils.isRawMigrationSqlEntityIncluded(
          entity.name,
          entity.tableName,
        )
      ) {
        throw new Error(
          `Snapshot SQL entity "${entity.name}" is excluded from raw migrations.`,
        );
      }
    }
    const controllerNames = new Set<string>();
    for (const controller of manifest.bucketControllers) {
      if (
        !controller ||
        typeof controller.name !== 'string' ||
        !controller.name ||
        controllerNames.has(controller.name) ||
        !TaonSudoUtils.isRawMigrationBucketControllerIncluded(
          controller.name,
        ) ||
        !Array.isArray(controller.files)
      ) {
        throw new Error(
          `Snapshot bucket controller "${controller.name}" is excluded from raw migrations.`,
        );
      }
      controllerNames.add(controller.name);
      const keys = new Set<string>();
      for (const file of controller.files) {
        if (
          !file ||
          typeof file.key !== 'string' ||
          !file.key ||
          keys.has(file.key) ||
          typeof file.file !== 'string' ||
          !this.isRelativeSnapshotFile(file.file) ||
          !Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          paths.has(file.file) ||
          (file.metadata !== undefined &&
            (!file.metadata ||
              typeof file.metadata !== 'object' ||
              Array.isArray(file.metadata) ||
              Object.values(file.metadata).some(
                value => typeof value !== 'string',
              )))
        ) {
          throw new Error(
            `Snapshot contains invalid bucket file metadata for "${controller.name}".`,
          );
        }
        this.assertSafeStorageKey(file.key);
        keys.add(file.key);
        paths.add(file.file);
      }
    }
    const expectedFileCount =
      manifest.sqlEntities.length +
      manifest.bucketControllers.reduce(
        (total, controller) => total + controller.files.length,
        0,
      );
    if (manifest.totalFiles !== expectedFileCount) {
      throw new Error('Snapshot manifest has invalid file totals.');
    }
    //#endregion
  }
  //#endregion

  //#region methods / is manifest
  private isManifest(value: unknown): value is TaonSudoRawMigrationManifest {
    //#region @websqlFunc
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const manifest = value as Partial<TaonSudoRawMigrationManifest>;
    return (
      manifest.format === SNAPSHOT_FORMAT &&
      (manifest.version === 1 || manifest.version === 2) &&
      typeof manifest.id === 'string' &&
      manifest.id.length > 0 &&
      typeof manifest.contextName === 'string' &&
      manifest.contextName.length > 0 &&
      (manifest.version === 1 ||
        (typeof manifest.name === 'string' &&
          this.isValidSnapshotName(manifest.name))) &&
      typeof manifest.createdAt === 'string' &&
      Number.isSafeInteger(manifest.totalBytes) &&
      (manifest.totalBytes ?? -1) >= 0 &&
      Number.isSafeInteger(manifest.totalFiles) &&
      (manifest.totalFiles ?? -1) >= 0 &&
      Array.isArray(manifest.sqlEntities) &&
      Array.isArray(manifest.bucketControllers)
    );
    //#endregion
  }
  //#endregion

  //#region methods / write object
  private async writeObject(
    context: EndpointContext,
    key: string,
    producer: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
  ): Promise<void> {
    //#region @websqlFunc
    //#region @backendFunc

    //#region @cjsRemove
    if (this.isR2Runtime()) {
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      await producer(async chunk => {
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      });

      const data = new Uint8Array(totalBytes);

      let offset = 0;

      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }

      const result = await this.getR2Bucket(context).put(key, data);

      if (!result) {
        throw new Error(`Raw migration object "${key}" was not stored.`);
      }

      return;
    }
    //#endregion

    //#region @esmRemove
    const filePath = this.localObjectPath(context, key);

    await fse.ensureDir(path.dirname(filePath));

    const writable = Writable.toWeb(
      fse.createWriteStream(filePath),
    ) as WritableStream<Uint8Array>;

    const writer = writable.getWriter();

    try {
      await producer(chunk => writer.write(chunk));

      await writer.close();
    } catch (error) {
      try {
        await writer.abort(error);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Raw migration object "${key}" failed and stream cleanup also failed.`,
        );
      }

      throw error;
    }
    //#endregion

    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / open object
  private async openObject(
    context: EndpointContext,
    key: string,
  ): Promise<ReadableStream<Uint8Array>> {
    //#region @websqlFunc
    //#region @backendFunc
    if (this.isR2Runtime()) {
      const object = await this.getR2Bucket(context).get(key);
      if (!object) {
        throw new Error(`Raw migration object "${key}" was not found.`);
      }
      return object.body as ReadableStream<Uint8Array>;
    }
    //#region @esmRemove
    return Readable.toWeb(
      fse.createReadStream(this.localObjectPath(context, key)),
    ) as ReadableStream<Uint8Array>;
    //#endregion
    return void 0 as any;
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / assert object exists
  private async assertObjectExists(
    context: EndpointContext,
    key: string,
  ): Promise<void> {
    //#region @websqlFunc
    if (this.isR2Runtime()) {
      const object = await this.getR2Bucket(context).head(key);
      if (!object) {
        throw new Error(`Required snapshot object is missing: "${key}".`);
      }
      return;
    }
    const stat = await fse.stat(this.localObjectPath(context, key));
    if (!stat.isFile()) {
      throw new Error(`Required snapshot object is missing: "${key}".`);
    }
    //#endregion
  }
  //#endregion

  //#region methods / delete prefix
  private async deletePrefix(
    context: EndpointContext,
    prefix: string,
  ): Promise<void> {
    //#region @websqlFunc
    if (this.isR2Runtime()) {
      const bucket = this.getR2Bucket(context);
      const keys = await this.listR2Keys(bucket, prefix);
      for (let start = 0; start < keys.length; start += 1000) {
        await bucket.delete(keys.slice(start, start + 1000));
      }
      return;
    }
    const pathToRemove = this.localObjectPath(context, prefix);
    await fse.remove(pathToRemove);
    //#endregion
  }
  //#endregion

  //#region methods / list r2 keys
  private async listR2Keys(
    bucket: R2Bucket,
    prefix: string,
  ): Promise<string[]> {
    //#region @websqlFunc
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await bucket.list({ prefix, cursor, limit: 1000 });
      keys.push(...result.objects.map(object => object.key));
      cursor = result.truncated ? result.cursor : undefined;
    } while (cursor);
    return keys;
    //#endregion
  }
  //#endregion

  //#region methods / for each line
  private async forEachLine(
    context: EndpointContext,
    storageKey: string,
    processLine: (line: string) => Promise<void>,
  ): Promise<void> {
    //#region @websqlFunc
    const stream = await this.openObject(context, storageKey);
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    let buffered = '';
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) {
          break;
        }
        buffered += decoder.decode(result.value, { stream: true });
        const lines = buffered.split('\n');
        buffered = lines.pop() || '';
        for (const line of lines) {
          await processLine(line);
        }
      }
      buffered += decoder.decode();
      if (buffered) {
        await processLine(buffered);
      }
    } finally {
      reader.releaseLock();
    }
    //#endregion
  }
  //#endregion

  //#region methods / open bucket object
  private async openBucketObject(
    context: EndpointContext,
    controllerName: string,
    key: string,
  ): Promise<ReadableStream<Uint8Array>> {
    //#region @websqlFunc
    //#region @backendFunc
    if (this.isR2Runtime()) {
      const object = await this.getR2Bucket(context).get(
        this.bucketObjectKey(controllerName, key),
      );
      if (!object) {
        throw new Error(
          `Bucket object "${controllerName}/${key}" disappeared.`,
        );
      }
      return object.body as ReadableStream<Uint8Array>;
    }
    //#region @esmRemove
    return Readable.toWeb(
      fse.createReadStream(
        this.localBucketObjectPath(context, controllerName, key),
      ),
    ) as ReadableStream<Uint8Array>;
    //#endregion
    return void 0 as any;
    //#endregion
    //#endregion
  }
  //#endregion

  //#region methods / list bucket files
  private async listBucketFiles(
    controller: TaonBaseStorageController,
  ): Promise<TaonStorageObject[]> {
    //#region @websqlFunc
    const files = await controller.list({})();
    if (!Array.isArray(files)) {
      throw new Error(
        `Storage controller "${controller.constructor.name}" returned an invalid file listing.`,
      );
    }
    const keys = new Set<string>();
    for (const file of files as TaonStorageObject[]) {
      if (
        !file ||
        typeof file.key !== 'string' ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        keys.has(file.key) ||
        (file.contentType !== undefined &&
          typeof file.contentType !== 'string') ||
        (file.fileName !== undefined && typeof file.fileName !== 'string') ||
        (file.metadata !== undefined &&
          (!file.metadata ||
            typeof file.metadata !== 'object' ||
            Array.isArray(file.metadata) ||
            Object.values(file.metadata).some(
              value => typeof value !== 'string',
            )))
      ) {
        throw new Error(
          `Storage controller "${controller.constructor.name}" returned invalid or duplicate file metadata.`,
        );
      }
      this.assertSafeStorageKey(file.key);
      keys.add(file.key);
    }
    return files as TaonStorageObject[];
    //#endregion
  }
  //#endregion

  //#region methods / get included bucket controllers
  getIncludedBucketControllers(
    context: EndpointContext,
  ): { name: string; classFn: Function }[] {
    //#region @websqlFunc
    return context
      .getClassFunByArr(Models.ClassType.CONTROLLER)
      .map(classFn => ({
        name: ClassHelpers.getName(classFn),
        classFn,
      }))
      .filter(
        item =>
          (item.classFn === TaonBaseStorageController ||
            item.classFn.prototype instanceof TaonBaseStorageController) &&
          TaonSudoUtils.isRawMigrationBucketControllerIncluded(item.name),
      );
    //#endregion
  }
  //#endregion

  //#region methods / get storage controller
  private getStorageController(
    context: EndpointContext,
    controllerName: string,
  ): TaonBaseStorageController {
    //#region @websqlFunc
    const controllerClass = this.getIncludedBucketControllers(context).find(
      item => item.name === controllerName,
    );
    if (!controllerClass) {
      throw new Error(
        `Storage controller "${controllerName}" is not eligible for raw migrations.`,
      );
    }
    const controller = context.getInstanceBy(controllerClass.classFn as any);
    if (!(controller instanceof TaonBaseStorageController)) {
      throw new Error(`Storage controller "${controllerName}" is unavailable.`);
    }
    return controller;
    //#endregion
  }
  //#endregion

  //#region methods / order mapped entities for restore
  private orderMappedEntitiesForRestore(
    entities: {
      mapping: TaonSudoRawMigrationEntityMapping;
      source: TaonSudoRawMigrationEntity;
      destination: NonNullable<
        EndpointContext['connection']
      >['entityMetadatas'][number];
    }[],
  ): typeof entities {
    //#region @websqlFunc
    const entitiesByTable = new Map(
      entities.map(entity => [entity.destination.tableName, entity]),
    );
    const pending = new Set(entitiesByTable.keys());
    const ordered: typeof entities = [];
    while (pending.size) {
      const next = [...pending].find(tableName => {
        const tableMetadata = entitiesByTable.get(tableName)!.destination;
        return tableMetadata.foreignKeys.every(
          key => !pending.has(key.referencedEntityMetadata.tableName),
        );
      });
      if (!next) {
        throw new Error(
          'The SQL schema contains cyclic foreign keys; a safe raw restore cannot be staged.',
        );
      }
      pending.delete(next);
      ordered.push(entitiesByTable.get(next)!);
    }
    return ordered;
    //#endregion
  }
  //#endregion

  //#region methods / current schema entities
  currentSchemaEntities(
    context: EndpointContext,
  ): TaonSudoRawMigrationSchemaEntity[] {
    //#region @websqlFunc
    return context
      .connection!.entityMetadatas.filter(metadata =>
        TaonSudoUtils.isRawMigrationSqlEntityIncluded(
          metadata.name,
          metadata.tableName,
        ),
      )
      .map(metadata => ({
        name: metadata.name,
        tableName: metadata.tableName,
        columns: metadata.columns
          .filter(column => {
            const hasTaonRepo = !!this.ctx.getClassFunByClassName(
              metadata.tableName,
            );
            return hasTaonRepo
              ? !column.isVirtual && !column.isVirtualProperty
              : true;
          })
          .map(column => this.columnSchema(column)),
        foreignKeys: metadata.foreignKeys.map(key => ({
          columns: key.columns.map(column => column.databaseName),
          referencedTableName: key.referencedEntityMetadata.tableName,
          referencedColumns: key.referencedColumns.map(
            column => column.databaseName,
          ),
        })),
      }));
    //#endregion
  }
  //#endregion

  //#region methods / unique column groups
  private uniqueColumnGroups(
    metadata: NonNullable<
      EndpointContext['connection']
    >['entityMetadatas'][number],
  ): string[][] {
    //#region @websqlFunc
    return [
      ...metadata.uniques.map(unique =>
        unique.columns.map(column => column.databaseName),
      ),
      ...metadata.indices
        .filter(index => index.isUnique && !index.where)
        .map(index => index.columns.map(column => column.databaseName)),
    ];
    //#endregion
  }
  //#endregion

  //#region methods / column schema
  private columnSchema(
    column: NonNullable<
      EndpointContext['connection']
    >['entityMetadatas'][number]['columns'][number],
  ): TaonSudoRawMigrationColumn {
    //#region @websqlFunc
    const type =
      typeof column.type === 'string'
        ? column.type
        : column.type?.name || 'unknown';
    const defaultValue =
      column.default === undefined
        ? undefined
        : typeof column.default === 'function'
          ? column.default()
          : String(column.default);
    return {
      databaseName: column.databaseName,
      propertyPath: column.propertyPath,
      type,
      primary: column.isPrimary,
      nullable: column.isNullable,
      generated: column.isGenerated,
      unique: this.uniqueColumnGroups(column.entityMetadata).some(
        columns => columns.length === 1 && columns[0] === column.databaseName,
      ),
      default: defaultValue,
    };
    //#endregion
  }
  //#endregion

  //#region methods / column type compatibility
  areColumnTypesCompatible(
    source: TaonSudoRawMigrationColumn,
    destination: TaonSudoRawMigrationColumn,
  ): boolean {
    //#region @websqlFunc
    if (!source.type || !destination.type) {
      return true;
    }
    const normalize = (type: string): string =>
      type.toLowerCase().replace(/\s+/g, '').replace(/\(.*/, '');
    const sourceType = normalize(source.type);
    const destinationType = normalize(destination.type);
    if (sourceType === destinationType) {
      return true;
    }
    const families = [
      ['int', 'integer', 'bigint', 'smallint', 'tinyint', 'number'],
      ['varchar', 'nvarchar', 'char', 'text', 'string', 'clob'],
      ['bool', 'boolean'],
      ['date', 'datetime', 'timestamp', 'timestamptz'],
      ['blob', 'binary', 'varbinary', 'bytea', 'buffer'],
      ['decimal', 'numeric', 'float', 'double', 'real'],
    ];
    return families.some(
      family => family.includes(sourceType) && family.includes(destinationType),
    );
    //#endregion
  }
  //#endregion

  //#region methods / schema fingerprint
  async schemaFingerprint(schema: {
    entities: TaonSudoRawMigrationSchemaEntity[];
    buckets: string[];
  }): Promise<string> {
    //#region @websqlFunc
    const normalized = JSON.stringify({
      entities: [...schema.entities]
        .sort((a, b) => a.tableName.localeCompare(b.tableName))
        .map(entity => ({
          ...entity,
          columns: [...entity.columns]
            .map(column => ({
              databaseName: column.databaseName,
              propertyPath: column.propertyPath,
              type: column.type,
              primary: column.primary,
              nullable: column.nullable,
              generated: column.generated,
              default: column.default,
            }))
            .sort((a, b) => a.databaseName.localeCompare(b.databaseName)),
          foreignKeys: [...entity.foreignKeys].sort((a, b) =>
            `${a.columns.join(',')}:${a.referencedTableName}`.localeCompare(
              `${b.columns.join(',')}:${b.referencedTableName}`,
            ),
          ),
        })),
      buckets: [...schema.buckets].sort(),
    });
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(normalized),
    );
    return Array.from(new Uint8Array(digest), byte =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    //#endregion
  }
  //#endregion

  //#region methods / read first row columns
  async readFirstRowColumns(
    context: EndpointContext,
    storageKey: string,
  ): Promise<string[]> {
    //#region @websqlFunc
    const stream = await this.openObject(context, storageKey);
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) {
          buffered += decoder.decode();
          break;
        }
        buffered += decoder.decode(result.value, { stream: true });
        if (buffered.includes('\n')) {
          break;
        }
      }
      const line = buffered.split('\n', 1)[0]?.trim();
      if (!line) {
        return [];
      }
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Snapshot contains invalid SQL row data.');
      }
      return Object.keys(parsed);
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    //#endregion
  }
  //#endregion

  //#region methods / require sql connection
  requireSqlConnection(context: EndpointContext): void {
    //#region @websqlFunc
    if (!context.connection) {
      throw new Error(
        `Context "${context.contextName}" does not have an initialized SQL connection.`,
      );
    }
    //#endregion
  }
  //#endregion

  //#region methods / snapshot metadata repository
  private snapshotMetadataRepository(
    context: EndpointContext,
  ): Repository<TaonSudoSnapshotEntity> {
    //#region @websqlFunc
    this.requireSqlConnection(context);
    const entityClass = context.getClassFunByClassName(
      'TaonSudoSnapshotEntity',
    );
    if (!entityClass) {
      throw new Error(
        `TaonSudoSnapshotEntity is not registered in context "${context.contextName}".`,
      );
    }
    return context.connection!.getRepository(
      entityClass as any,
    ) as Repository<TaonSudoSnapshotEntity>;
    //#endregion
  }
  //#endregion

  //#region methods / store snapshot metadata
  private async storeSnapshotMetadata(
    context: EndpointContext,
    metadata: Pick<
      TaonSudoSnapshotEntity,
      | 'snapshotId'
      | 'contextName'
      | 'name'
      | 'createdAt'
      | 'totalBytes'
      | 'totalFiles'
    >,
  ): Promise<void> {
    //#region @websqlFunc
    await this.snapshotMetadataRepository(context).save(metadata);
    //#endregion
  }
  //#endregion

  //#region methods / delete snapshot metadata
  private async deleteSnapshotMetadata(
    context: EndpointContext,
    snapshotId: string,
  ): Promise<void> {
    //#region @websqlFunc
    const repository = this.snapshotMetadataRepository(context);
    const records = await repository.find({
      where: { contextName: context.contextName, snapshotId },
    });
    if (records.length) {
      await repository.remove(records);
    }
    //#endregion
  }
  //#endregion

  //#region methods / validate snapshot name
  private validateSnapshotName(name: string): string {
    //#region @websqlFunc
    const normalized = typeof name === 'string' ? name.trim() : '';
    if (!this.isValidSnapshotName(normalized)) {
      throw new Error(
        'Snapshot name is required and must be 1-120 characters.',
      );
    }
    return normalized;
    //#endregion
  }
  //#endregion

  //#region methods / is valid snapshot name
  private isValidSnapshotName(name: unknown): name is string {
    //#region @websqlFunc
    return (
      typeof name === 'string' &&
      name.trim().length > 0 &&
      name.trim().length <= 120
    );
    //#endregion
  }
  //#endregion

  //#region methods / context prefix
  private contextPrefix(context: EndpointContext): string {
    //#region @websqlFunc
    return `${RAW_MIGRATION_ROOT}/${encodeURIComponent(context.contextName)}/`;
    //#endregion
  }
  //#endregion

  //#region methods / snapshot prefix
  snapshotPrefix(context: EndpointContext, id: string): string {
    //#region @websqlFunc
    return `${this.contextPrefix(context)}${id}/`;
    //#endregion
  }
  //#endregion

  //#region methods / local context directory
  private localContextDirectory(context: EndpointContext): string {
    //#region @websqlFunc
    return path.join(
      context.bucketFileDbLocationBase,
      RAW_MIGRATION_ROOT,
      encodeURIComponent(context.contextName),
    );
    //#endregion
  }
  //#endregion

  //#region methods / local snapshot directory
  private localSnapshotDirectory(context: EndpointContext, id: string): string {
    //#region @websqlFunc
    this.assertSnapshotId(id, true);
    return path.join(this.localContextDirectory(context), id);
    //#endregion
  }
  //#endregion

  //#region methods / local snapshot object path
  private localSnapshotObjectPath(
    context: EndpointContext,
    id: string,
    relativePath: string,
  ): string {
    //#region @websqlFunc
    if (!this.isRelativeSnapshotFile(relativePath)) {
      throw new Error('Invalid raw migration object path.');
    }
    return path.join(
      this.localSnapshotDirectory(context, id),
      ...relativePath.split('/'),
    );
    //#endregion
  }
  //#endregion

  //#region methods / local object path
  private localObjectPath(context: EndpointContext, key: string): string {
    //#region @websqlFunc
    const root = path.resolve(context.bucketFileDbLocationBase);
    const fullPath = path.resolve(root, ...key.split('/'));
    if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) {
      throw new Error('Invalid raw migration object path.');
    }
    return fullPath;
    //#endregion
  }
  //#endregion

  //#region methods / local bucket object path
  private localBucketObjectPath(
    context: EndpointContext,
    controllerName: string,
    key: string,
  ): string {
    //#region @websqlFunc
    this.assertSafeStorageKey(key);
    const root = path.resolve(context.bucketFileDbLocationBase, controllerName);
    const fullPath = path.resolve(root, ...key.split('/'));
    if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) {
      throw new Error('Invalid bucket object path.');
    }
    return fullPath;
    //#endregion
  }
  //#endregion

  //#region methods / bucket object key
  private bucketObjectKey(controllerName: string, key: string): string {
    //#region @websqlFunc
    this.assertSafeStorageKey(key);
    return `${controllerName}/${key}`;
    //#endregion
  }
  //#endregion

  //#region methods / assert safe storage key
  private assertSafeStorageKey(key: string): void {
    //#region @websqlFunc
    if (
      !key ||
      key.startsWith('/') ||
      key.includes('\\') ||
      key.split('/').some(part => !part || part === '.' || part === '..')
    ) {
      throw new Error(`Invalid bucket object key "${key}".`);
    }
    //#endregion
  }
  //#endregion

  //#region methods / is relative snapshot file
  private isRelativeSnapshotFile(file: string): boolean {
    //#region @websqlFunc
    return (
      !!file &&
      !file.startsWith('/') &&
      !file.includes('\\') &&
      !file.includes('\0') &&
      !file.includes(':') &&
      file.split('/').every(part => !!part && part !== '.' && part !== '..')
    );
    //#endregion
  }
  //#endregion

  //#region methods / is snapshot id
  private isSnapshotId(id: string): boolean {
    //#region @websqlFunc
    return /^[0-9a-f-]{36}$/.test(id);
    //#endregion
  }
  //#endregion

  //#region methods / assert snapshot id
  assertSnapshotId(id: string, allowStaging = false): void {
    //#region @websqlFunc
    if (
      !this.isSnapshotId(id) &&
      !(allowStaging && /^staging-[0-9a-f-]{36}$/.test(id))
    ) {
      throw new Error('Invalid raw migration snapshot identifier.');
    }
    //#endregion
  }
  //#endregion

  //#region methods / is r2 runtime
  private isR2Runtime(): boolean {
    //#region @websqlFunc
    return UtilsOs.isRunningInCloudflareWorker();
    //#endregion
  }
  //#endregion

  //#region methods / get r2 bucket
  private getR2Bucket(context: EndpointContext): R2Bucket {
    //#region @websqlFunc
    const bucket = context.R2;
    if (!bucket) {
      throw new Error(
        `Context "${context.contextName}" has no configured R2 bucket.`,
      );
    }
    return bucket;
    //#endregion
  }
  //#endregion
}
