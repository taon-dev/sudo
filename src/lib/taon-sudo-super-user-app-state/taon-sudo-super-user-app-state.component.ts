//#region imports
import { AsyncPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, Input } from '@angular/core';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { RouterOutlet } from '@angular/router';
import { Translation } from '@taon-dev/i18n/src';
import { Taon, TaonAppStateModel } from 'taon/src';
//#endregion

const t = Translation.for(Taon.__FILE_RELATIVE_PATH, Taon.LANG_IMPORT_MAP);

@Component({
  selector: 'taon-sudo-super-user-app-state',
  templateUrl: './taon-sudo-super-user-app-state.component.html',
  styleUrls: ['./taon-sudo-super-user-app-state.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AsyncPipe, RouterOutlet, MatProgressBarModule],
})
export class TaonSudoSuperUserAppStateComponent {
  t = t.for(this);
  @Input() state: TaonAppStateModel | null = null;

  progress(): number | null {
    const progress = this.state?.operationProgress;
    if (!progress || progress.totalSteps == null) return null;
    if (progress.totalSteps === 0) return 100;
    return Math.round((progress.completedSteps / progress.totalSteps) * 100);
  }
}
