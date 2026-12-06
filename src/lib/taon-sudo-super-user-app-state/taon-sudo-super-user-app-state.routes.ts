//#region imports
import { Routes } from '@angular/router';
import { adminLazyRoute } from '@taon-dev/ui/src';
//#endregion

export const TaonSudoSuperUserAppStateRoutes: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('./taon-sudo-super-user-app-state.component').then(
        m => m.TaonSudoSuperUserAppStateComponent,
      ),

    children: [
      // adminLazyRoute({
      //   path: 'dashboard',
      //   menuItem: 'Dashboard',
      //   icon: 'dashboard',
      //   expandable: false,
      //   loader: () =>
      //     import('./anothermodule.routes').then(m => m.DashboardRoutes),
      // }),
    ],
  },
];

/**
 * By default exporting TaonSudoSuperUserAppStateRoutes,
 * the command `taon generate:app:routes`
 * will automatically add them to the root routes in ./src/app.ts.
 */
// export default TaonSudoSuperUserAppStateRoutes;
