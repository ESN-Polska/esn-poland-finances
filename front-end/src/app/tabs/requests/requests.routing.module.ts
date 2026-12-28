import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';

import { RequestsPage } from './requests.page';
import { RequestFormPage } from './submit/request-form.page';
import { RequestViewPage } from './view/request-view.page';
import { RequestReviewPage } from './review/request-review.page';
import { ManageRequestsPage } from './manage/manage-requests.page';
import { PayoutsPage } from './payouts/payouts.page';
import { AdvanceSettlementPage } from './advance-settlement/advance-settlement.page';

const routes: Routes = [
  {
    path: '',
    component: RequestsPage
  },
  {
    path: 'payouts',
    data: { titleKey: 'REQUESTS.PAYOUTS.TITLE' },
    component: PayoutsPage
  },
  {
    path: 'manage',
    data: { titleKey: 'REQUESTS.MANAGE_PANEL.TITLE' },
    component: ManageRequestsPage
  },
  {
    path: 'manage/payouts',
    data: { titleKey: 'REQUESTS.PAYOUTS.TITLE' },
    component: PayoutsPage
  },
  {
    path: 'manage/review/:id',
    data: { titleKey: 'REQUESTS.REVIEW_PANEL.BADGE' },
    component: RequestReviewPage
  },
  {
    path: 'manage/review/:year/:id',
    data: { titleKey: 'REQUESTS.REVIEW_PANEL.BADGE' },
    component: RequestReviewPage
  },
  {
    path: 'submit',
    data: { titleKey: 'REQUESTS.NEW_TITLE' },
    component: RequestFormPage
  },
  {
    path: 'edit/:id',
    data: { titleKey: 'REQUESTS.EDIT_TITLE' },
    component: RequestFormPage
  },
  {
    path: 'edit/:year/:id',
    data: { titleKey: 'REQUESTS.EDIT_TITLE' },
    component: RequestFormPage
  },
  {
    path: 'view/:id',
    data: { titleKey: 'REQUESTS.VIEW_DETAILS' },
    component: RequestViewPage
  },
  {
    path: 'view/:year/:id',
    data: { titleKey: 'REQUESTS.VIEW_DETAILS' },
    component: RequestViewPage
  },
  {
    path: 'settle-advance/:id',
    data: { titleKey: 'REQUESTS.ADVANCE_SETTLEMENT.TITLE' },
    component: AdvanceSettlementPage
  },
  {
    path: 'review/:id',
    data: { titleKey: 'REQUESTS.REVIEW_PANEL.BADGE' },
    component: RequestReviewPage
  },
  {
    path: 'review/:year/:id',
    data: { titleKey: 'REQUESTS.REVIEW_PANEL.BADGE' },
    component: RequestReviewPage
  }
];

@NgModule({
  imports: [RouterModule.forChild(routes)],
  exports: [RouterModule]
})
export class RequestsRoutingModule {}
