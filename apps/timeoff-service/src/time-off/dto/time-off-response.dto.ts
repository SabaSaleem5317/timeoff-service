import { RequestStatus } from '@contracts';

export interface TimeOffRequestView {
  id: string;
  employeeId: string;
  locationId: string;
  startDate: string;
  endDate: string;
  days: number;
  status: RequestStatus;
  managerId: string | null;
  decisionReason: string | null;
  decidedAt: string | null;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitResponse {
  id: string;
  status: RequestStatus;
  days: number;
  availableDaysAfter: number;
}
