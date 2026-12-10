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
        data: { titleKey: 'TABS.RULES' },
        loadChildren: () => import('./rules/rules.module').then((m) => m.RulesModule)
      },
      {
        path: 'requests',
        data: { titleKey: 'COMMON.REQUESTS' },
        loadChildren: () => import('./requests/requests.module').then((m) => m.RequestsModule)
      },
      {
        path: 'finances',
        data: { titleKey: 'COMMON.FINANCES' },
        loadChildren: () => import('./finances/finances.module').then((m) => m.FinancesModule)
      },
      {
        path: 'my-section',
        data: { titleKey: 'TABS.MY_SECTION' },
        loadComponent: () => import('./my-section/my-section.page').then((m) => m.MySectionPage)
      },
      {
        path: 'my-budget',
        data: { titleKey: 'TABS.MY_BUDGET' },
        loadComponent: () => import('./my-budget/my-budget.page').then((m) => m.MyBudgetPage)
      },
      {
        path: 'profile',
        data: { titleKey: 'TABS.PROFILE' },
        loadChildren: () => import('./profile/profile.module').then((m) => m.ProfileModule)
      },
      {
        path: 'configurations',
        data: { titleKey: 'TABS.CONFIGURATIONS' },
        loadChildren: () => import('./configurations/configurations.module').then((m) => m.ConfigurationsModule)
      },
      {
        path: 'credits',
        data: { titleKey: 'PROFILE.CREDITS_AND_LICENSE' },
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
