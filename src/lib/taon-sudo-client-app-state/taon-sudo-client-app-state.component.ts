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
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { RouterOutlet } from '@angular/router';
import { Translation } from '@taon-dev/i18n/src';
import { Taon, TaonPublicAppState } from 'taon/src';
import { exhaustMap, Subject, Subscription, takeUntil, timer } from 'rxjs';

import { TaonSudoApiService } from '../taon-sudo/taon-sudo.api.service';
//#endregion

const t = Translation.for(Taon.__FILE_RELATIVE_PATH, Taon.LANG_IMPORT_MAP);

@Component({
  selector: 'taon-sudo-client-app-state',
  templateUrl: './taon-sudo-client-app-state.component.html',
  styleUrls: ['./taon-sudo-client-app-state.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AsyncPipe, RouterOutlet, MatProgressBarModule],
  providers: [TaonSudoApiService],
})
export class TaonSudoClientAppStateComponent implements OnInit, OnDestroy {
  t = t.for(this);

  private readonly api = inject(TaonSudoApiService);
  private readonly destroy$ = new Subject<void>();
  private subscription?: Subscription;
  private wasUnavailable = false;

  readonly state = signal<TaonPublicAppState | null>(null);
  readonly connectionLost = signal(false);

  ngOnInit(): void {
    this.subscription = timer(0, 5000)
      .pipe(
        exhaustMap(() =>
          this.api
            .getPublicAppState()
            .then(value => ({ value, lost: false }))
            .catch(() => ({ value: null, lost: true })),
        ),
        takeUntil(this.destroy$),
      )
      .subscribe(result => {
        this.connectionLost.set(result.lost);
        if (!result.value) return;
        if (!result.value.available) {
          this.wasUnavailable = true;
          this.state.set(result.value);
          return;
        }
        this.state.set(result.value);
        if (this.wasUnavailable) {
          window.location.reload();
        }
      });
  }

  ngOnDestroy(): void {
    this.subscription?.unsubscribe();
    this.destroy$.next();
    this.destroy$.complete();
  }
}
