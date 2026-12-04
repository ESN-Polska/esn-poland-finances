import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';
import { TabsComponent } from './tabs.component';

const routes: Routes = [
  {
    path: '',
    component: TabsComponent,
    children: [
      {
        path: '',
        redirectTo: 'home',
        pathMatch: 'full'
      },
      {
        path: 'home',
        loadChildren: () => import('./home/home.module').then((m) => m.HomeModule)
      },
      {
        path: 'rules',
        loadChildren: () => import('./rules/rules.module').then((m) => m.RulesModule)
      },
      {
        path: 'requests',
        loadChildren: () => import('./requests/requests.module').then((m) => m.RequestsModule)
      },
      {
        path: 'finances',
        loadChildren: () => import('./finances/finances.module').then((m) => m.FinancesModule)
      },
      {
        path: 'my-section',
        loadComponent: () => import('./my-section/my-section.page').then((m) => m.MySectionPage)
      },
      {
        path: 'my-budget',
        loadComponent: () => import('./my-budget/my-budget.page').then((m) => m.MyBudgetPage)
      },
      {
        path: 'profile',
        loadChildren: () => import('./profile/profile.module').then((m) => m.ProfileModule)
      },
      {
        path: 'configurations',
        loadChildren: () => import('./configurations/configurations.module').then((m) => m.ConfigurationsModule)
      },
      {
        path: 'credits',
        loadComponent: () => import('./credits/credits.page').then((m) => m.CreditsPage)
      }
    ]
  }
];

@NgModule({
  imports: [RouterModule.forChild(routes)],
  exports: [RouterModule]
})
export class TabsComponentRoutingModule {}
