import { Component, Input } from '@angular/core';
import { FinancialRequest } from '@models/financial-request.model';

export type StepperStepState =
  | 'completed'
  | 'active'
  | 'warning'
  | 'rejected'
  | 'waiting'
  | 'cancelled'
  | 'pending';

export type StepperSegmentState = 'pending' | 'active' | 'completed' | 'warning' | 'rejected';

export interface RequestStepperStep {
  number: number;
  labelKey: string;
  state: StepperStepState;
}

export interface RequestStepperModel {
  steps: [RequestStepperStep, RequestStepperStep, RequestStepperStep, RequestStepperStep];
  segments: [StepperSegmentState, StepperSegmentState, StepperSegmentState];
}

/**
 * Builds the 4-step progression state for a submitted financial request.
 * Achieved milestones (Submitted, Approved, Paid) render as completed
 * immediately, while only ongoing review renders as active.
 */
export function buildRequestStepperModel(request?: FinancialRequest): RequestStepperModel {
  const status = request?.status;
  const step1: RequestStepperStep = {
    number: 1,
    labelKey: 'REQUESTS.STATUSES.SUBMITTED',
    state: 'completed'
  };

  if (status === 'IN_REVIEW') {
    return {
      steps: [
        step1,
        { number: 2, labelKey: 'REQUESTS.STATUSES.IN_REVIEW', state: 'active' },
        { number: 3, labelKey: 'REQUESTS.STATUSES.APPROVED', state: 'pending' },
        { number: 4, labelKey: 'REQUESTS.STATUSES.PAID', state: 'pending' }
      ],
      segments: ['active', 'pending', 'pending']
    };
  }

  if (status === 'CHANGES_REQUESTED') {
    return {
      steps: [
        step1,
        { number: 2, labelKey: 'REQUESTS.STATUSES.CHANGES_REQUESTED', state: 'warning' },
        { number: 3, labelKey: 'REQUESTS.STATUSES.APPROVED', state: 'pending' },
        { number: 4, labelKey: 'REQUESTS.STATUSES.PAID', state: 'pending' }
      ],
      segments: ['warning', 'pending', 'pending']
    };
  }

  if (status === 'APPROVED') {
    return {
      steps: [
        step1,
        { number: 2, labelKey: 'REQUESTS.STATUSES.IN_REVIEW', state: 'completed' },
        { number: 3, labelKey: 'REQUESTS.STATUSES.APPROVED', state: 'completed' },
        { number: 4, labelKey: 'REQUESTS.STATUSES.AWAITING_PAYOUT', state: 'waiting' }
      ],
      segments: ['completed', 'completed', 'pending']
    };
  }

  if (status === 'PAID') {
    return {
      steps: [
        step1,
        { number: 2, labelKey: 'REQUESTS.STATUSES.IN_REVIEW', state: 'completed' },
        { number: 3, labelKey: 'REQUESTS.STATUSES.APPROVED', state: 'completed' },
        { number: 4, labelKey: 'REQUESTS.STATUSES.PAID', state: 'completed' }
      ],
      segments: ['completed', 'completed', 'completed']
    };
  }

  if (status === 'REJECTED') {
    return {
      steps: [
        step1,
        { number: 2, labelKey: 'REQUESTS.STATUSES.IN_REVIEW', state: 'completed' },
        { number: 3, labelKey: 'REQUESTS.STATUSES.REJECTED', state: 'rejected' },
        { number: 4, labelKey: 'REQUESTS.STATUSES.PAID', state: 'cancelled' }
      ],
      segments: ['completed', 'rejected', 'pending']
    };
  }

  // SUBMITTED (or fallback)
  return {
    steps: [
      step1,
      { number: 2, labelKey: 'REQUESTS.STATUSES.IN_REVIEW', state: 'pending' },
      { number: 3, labelKey: 'REQUESTS.STATUSES.APPROVED', state: 'pending' },
      { number: 4, labelKey: 'REQUESTS.STATUSES.PAID', state: 'pending' }
    ],
    segments: ['pending', 'pending', 'pending']
  };
}

@Component({
  selector: 'app-request-status-stepper',
  templateUrl: './request-status-stepper.component.html',
  styleUrls: ['./request-status-stepper.component.scss']
})
export class RequestStatusStepperComponent {
  @Input() request?: FinancialRequest;
  @Input() compact: boolean = false;

  public get model(): RequestStepperModel {
    return buildRequestStepperModel(this.request);
  }
}
