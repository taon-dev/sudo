import { TestBed } from '@angular/core/testing';
import { TaonSudoMigrationsBackofficeComponent } from './taon-sudo-migrations-backoffice.component';

describe('TaonSudoMigrationsBackofficeComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TaonSudoMigrationsBackofficeComponent],
    }).compileComponents();
  });

  it('should create the component', () => {
    const fixture = TestBed.createComponent(
      TaonSudoMigrationsBackofficeComponent,
    );

    expect(fixture.componentInstance).toBeTruthy();
  });

  it('should have translation initialized', () => {
    const fixture = TestBed.createComponent(
      TaonSudoMigrationsBackofficeComponent,
    );

    expect(fixture.componentInstance.t).toBeDefined();
  });
});
