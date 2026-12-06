import { TestBed } from '@angular/core/testing';
import { TaonSudoSuperUserAppStateComponent } from './taon-sudo-super-user-app-state.component';

describe('TaonSudoSuperUserAppStateComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TaonSudoSuperUserAppStateComponent],
    }).compileComponents();
  });

  it('should create the component', () => {
    const fixture = TestBed.createComponent(TaonSudoSuperUserAppStateComponent);

    expect(fixture.componentInstance).toBeTruthy();
  });

  it('should have translation initialized', () => {
    const fixture = TestBed.createComponent(TaonSudoSuperUserAppStateComponent);

    expect(fixture.componentInstance.t).toBeDefined();
  });
});
