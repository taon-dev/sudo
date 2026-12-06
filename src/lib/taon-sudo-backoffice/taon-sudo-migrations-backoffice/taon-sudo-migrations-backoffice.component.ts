//#region imports
import {
  ChangeDetectionStrategy,
  Component,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import {
  MAT_DIALOG_DATA,
  MatDialog,
  MatDialogModule,
} from '@angular/material/dialog';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { Router, RouterOutlet } from '@angular/router';
import { Translation } from '@taon-dev/i18n/src';
import { TaonDatatableComponent } from '@taon-dev/ui/src';
import { RemoteMigration, Taon } from 'taon/src';
import { UtilsMigrations } from 'tnp-core/src';
import { MtxGridColumn } from '@ng-matero/extensions/grid';

import { TaonSudoConfirmDialogComponent } from '../taon-sudo-confirm-dialog.component';
import { TaonSudoApiService } from '../../taon-sudo/taon-sudo.api.service';
//#endregion

const t = Translation.for(Taon.__FILE_RELATIVE_PATH, Taon.LANG_IMPORT_MAP);

export interface MigrationSqlPreviewData {
  name: string;
  context: string;
  direction: 'UP' | 'DOWN';
  sql: string;
}

export interface MigrationBackofficeRow extends RemoteMigration {
  timestamp: string | number;
}

@Component({
  selector: 'taon-migration-sql-preview',
  template: `
    <h2 mat-dialog-title>{{ data.direction }} SQL — {{ data.name }}</h2>
    <mat-dialog-content>
      <p>{{ data.context }}</p>
      <textarea
        readonly
        [value]="displayedSql"
        aria-label="Migration SQL"></textarea>
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button
        mat-stroked-button
        type="button"
        (click)="copy()">
        Copy SQL
      </button>
      <button
        mat-flat-button
        type="button"
        mat-dialog-close>
        Close
      </button>
    </mat-dialog-actions>
  `,
  styles: [
    `
      textarea {
        width: min(760px, 85vw);
        min-height: 360px;
        resize: vertical;
        font-family: monospace;
      }
    `,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule, MatDialogModule],
})
export class MigrationSqlPreviewComponent {
  readonly data = inject<MigrationSqlPreviewData>(MAT_DIALOG_DATA);

  readonly displayedSql = this.formatSql(this.data.sql);

  formatSql(sql: string): string {
    try {
      const statements = JSON.parse(sql);
      if (
        Array.isArray(statements) &&
        statements.every(
          statement =>
            statement &&
            typeof statement === 'object' &&
            typeof statement.sql === 'string',
        )
      ) {
        return (
          statements.map(statement => statement.sql.trim()).join(';\n\n') + ';'
        );
      }
    } catch {
      // Raw SQL is valid even when it is not stored as JSON statements.
    }
    return sql
      .replace(/\s*;\s*(?=\S)/g, ';\n')
      .replace(
        /\s+(FROM|WHERE|JOIN|LEFT JOIN|RIGHT JOIN|INNER JOIN|ORDER BY|GROUP BY|HAVING|LIMIT)\b/gi,
        '\n$1',
      )
      .trim();
  }

  async copy(): Promise<void> {
    await navigator.clipboard?.writeText(this.displayedSql);
  }
}

@Component({
  selector: 'taon-sudo-migrations-backoffice',
  templateUrl: './taon-sudo-migrations-backoffice.component.html',
  styleUrls: ['./taon-sudo-migrations-backoffice.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterOutlet,
    MatButtonModule,
    MatDialogModule,
    MatInputModule,
    MatSelectModule,
    TaonDatatableComponent,
  ],
  providers: [TaonSudoApiService],
})
export class TaonSudoMigrationsBackofficeComponent implements OnInit {
  t = t.for(this);

  private readonly api = inject(TaonSudoApiService);
  private readonly dialog = inject(MatDialog);
  private readonly router = inject(Router);

  readonly contexts = signal<string[]>([]);
  readonly contextName = signal('');
  readonly migrations = signal<MigrationBackofficeRow[]>([]);
  readonly busy = signal(false);
  readonly errorMessage = signal('');

  readonly columns: MtxGridColumn[] = [
    {
      header: this.t.gettext('Timestamp'),
      field: 'timestamp',
      showExpand: true,
    },
    { header: this.t.gettext('Name'), field: 'name' },
    { header: this.t.gettext('Context'), field: 'context' },
    { header: this.t.gettext('Status'), field: 'status' },
  ];

  async ngOnInit(): Promise<void> {
    this.errorMessage.set('');
    try {
      this.contexts.set(await this.api.getSqlContexts());
      this.contextName.set(this.contexts()[0] || '');
      if (this.contextName()) await this.refresh();
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async selectContext(event: Event): Promise<void> {
    const target = event.target;
    if (target instanceof HTMLSelectElement) {
      this.contextName.set(target.value);
      await this.refresh();
    }
  }

  async refresh(): Promise<void> {
    this.busy.set(true);
    this.errorMessage.set('');
    try {
      const rows = await this.api.getSudoMigrations(this.contextName());
      this.migrations.set(
        rows.map(row => ({
          ...row,
          timestamp: UtilsMigrations.getTimestampFromClassName(row.name),
        })) as MigrationBackofficeRow[],
      );
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.busy.set(false);
    }
  }

  async runPending(): Promise<void> {
    if (
      await TaonSudoConfirmDialogComponent.confirm(this.dialog, {
        title: this.t.gettext('Run pending migrations?'),
        message: this.t.gettext(
          'Only migrations that have not been applied will run.',
        ),
        details: this.pendingMigrations().map(row => row.name),
        confirmLabel: this.t.gettext('Confirm and run'),
      })
    ) {
      await this.execute(() =>
        this.api.runSudoPendingMigrations(this.contextName()),
      );
    }
  }

  async runAll(): Promise<void> {
    if (
      await TaonSudoConfirmDialogComponent.confirm(this.dialog, {
        title: this.t.gettext('Revert and re-run all migrations?'),
        message: this.t.gettext(
          'This destructive operation will revert every applied migration and apply it again.',
        ),
        details: this.migrations()
          .filter(row => row.status === 'completed')
          .map(row => row.name),
        confirmLabel: this.t.gettext('Revert and re-run'),
        destructive: true,
        requiredPhrase: 'RE-RUN ALL',
      })
    ) {
      await this.execute(() =>
        this.api.runSudoAllMigrations(this.contextName()),
      );
    }
  }

  async runMigration(row: RemoteMigration): Promise<void> {
    if (
      await TaonSudoConfirmDialogComponent.confirm(this.dialog, {
        title: this.t.gettext('Run migration?'),
        message: row.name,
        details: [row.context],
        confirmLabel: this.t.gettext('Run migration'),
      })
    ) {
      await this.execute(() =>
        this.api.runSudoMigration(this.contextName(), row.name),
      );
    }
  }

  async revertTo(row: RemoteMigration): Promise<void> {
    const timestamp = UtilsMigrations.getTimestampFromClassName(row.name);
    const affected = this.migrations().filter(
      item =>
        Number(UtilsMigrations.getTimestampFromClassName(item.name)) >
        Number(timestamp),
    );
    if (
      await TaonSudoConfirmDialogComponent.confirm(this.dialog, {
        title: this.t.gettext('Revert migrations?'),
        message: this.t.gettext(
          'Migrations newer than the selected timestamp will be reverted. The selected migration remains applied.',
        ),
        details: affected.map(item => item.name),
        confirmLabel: this.t.gettext('Revert'),
        destructive: true,
      })
    ) {
      await this.execute(() =>
        this.api.revertSudoMigrations(this.contextName(), Number(timestamp)),
      );
    }
  }

  previewSql(row: RemoteMigration, direction: 'UP' | 'DOWN'): void {
    const sql = direction === 'UP' ? row.up_sql || '' : row.down_sql || '';
    this.dialog.open(MigrationSqlPreviewComponent, {
      data: {
        name: row.name,
        context: row.context,
        direction,
        sql,
      },
      width: '900px',
      maxWidth: '95vw',
    });
  }

  pendingMigrations(): RemoteMigration[] {
    return this.migrations().filter(row => row.status === 'pending');
  }

  private async execute(operation: () => Promise<unknown>): Promise<void> {
    this.busy.set(true);
    this.errorMessage.set('');
    try {
      await operation();
      await this.router.navigate(['/sudo/app-state']);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.busy.set(false);
    }
  }
}
