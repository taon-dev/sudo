import { TestBed } from '@angular/core/testing';
import { TaonSudoClientAppStateComponent } from './taon-sudo-client-app-state.component';

describe('TaonSudoClientAppStateComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TaonSudoClientAppStateComponent],
    }).compileComponents();
  });

  it('should create the component', () => {
    const fixture = TestBed.createComponent(TaonSudoClientAppStateComponent);

    expect(fixture.componentInstance).toBeTruthy();
  });

  it('should have translation initialized', () => {
    const fixture = TestBed.createComponent(TaonSudoClientAppStateComponent);

    expect(fixture.componentInstance.t).toBeDefined();
  });
});
