//#region imports
import { AsyncPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  inject,
  OnDestroy,
  OnInit,
  signal,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatSelectModule } from '@angular/material/select';
import { RouterOutlet } from '@angular/router';
import { Translation } from '@taon-dev/i18n/src';
import { Taon, TaonAppStateModel } from 'taon/src';
import { exhaustMap, Subject, Subscription, takeUntil, timer } from 'rxjs';
import { catchError, of } from 'rxjs';

import { TaonSudoApiService } from '../../taon-sudo/taon-sudo.api.service';
import { TaonSudoSuperUserAppStateComponent } from '../../taon-sudo-super-user-app-state/taon-sudo-super-user-app-state.component';
//#endregion

const t = Translation.for(Taon.__FILE_RELATIVE_PATH, Taon.LANG_IMPORT_MAP);

@Component({
  selector: 'taon-sudo-app-state-backoffice',
  templateUrl: './taon-sudo-app-state-backoffice.component.html',
  styleUrls: ['./taon-sudo-app-state-backoffice.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AsyncPipe,
    RouterOutlet,
    MatButtonModule,
    MatProgressBarModule,
    MatSelectModule,
    TaonSudoSuperUserAppStateComponent,
  ],
  providers: [TaonSudoApiService],
})
export class TaonSudoAppStateBackofficeComponent implements OnInit, OnDestroy {
  t = t.for(this);

  private readonly api = inject(TaonSudoApiService);
  private readonly destroy$ = new Subject<void>();
  private subscription?: Subscription;

  readonly contexts = signal<string[]>([]);
  readonly contextName = signal('');
  readonly state = signal<TaonAppStateModel | null>(null);
  readonly stale = signal(false);

  async ngOnInit(): Promise<void> {
    this.contexts.set(await this.api.getSqlContexts());
    this.contextName.set(this.contexts()[0] || '');
    if (!this.contextName()) return;
    this.subscription = timer(0, 2000)
      .pipe(
        exhaustMap(() =>
          this.api
            .getSudoAppState(this.contextName())
            .then(value => ({ value, stale: false }))
            .catch(() => ({ value: null, stale: true })),
        ),
        catchError(() => of({ value: null, stale: true })),
        takeUntil(this.destroy$),
      )
      .subscribe(result => {
        this.stale.set(result.stale);
        if (result.value) this.state.set(result.value);
      });
  }

  ngOnDestroy(): void {
    this.subscription?.unsubscribe();
    this.destroy$.next();
    this.destroy$.complete();
  }

  async selectContext(event: Event): Promise<void> {
    const target = event.target;
    if (target instanceof HTMLSelectElement) {
      this.contextName.set(target.value);
      await this.refresh();
    }
  }

  async refresh(): Promise<void> {
    try {
      this.state.set(await this.api.getSudoAppState(this.contextName()));
      this.stale.set(false);
    } catch {
      this.stale.set(true);
    }
  }

  async setManualState(state: 'running' | 'maintenance'): Promise<void> {
    if (!this.contextName()) return;
    this.state.set(
      await this.api.setSudoManualAppState(this.contextName(), state),
    );
  }
}
