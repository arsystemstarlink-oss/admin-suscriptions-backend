export interface CreateClientDto {
  firstName: string;
  lastName: string;
  phone: string;
  dni?: string;
  email?: string;
  address?: string;
  notes?: string;
}

export interface UpdateClientDto {
  firstName?: string;
  lastName?: string;
  phone?: string;
  dni?: string | null;
  email?: string;
  address?: string;
  notes?: string;
}

export interface CreatePlanDto {
  name: string;
  price: number;
  description?: string;
  active?: boolean;
}

export interface UpdatePlanDto {
  name?: string;
  price?: number;
  description?: string;
  active?: boolean;
}

export interface HistoricalPaymentDto {
  periodLabel: string;
  startDate: string;
  endDate: string;
  amount: number;
  paidAt: string;
  paymentMethod: string;
  notes?: string;
}

export interface CreateSubscriptionDto {
  clientId: string;
  planId: string;
  kitNumber: string;
  accountNumber?: string;
  nickname?: string | null;
  billingDay: number;
  maxOverduePeriods: number;
  activationDate?: string;
  historicalPayments?: HistoricalPaymentDto[];
}

export interface UpdateSubscriptionDto {
  planId?: string;
  kitNumber?: string;
  accountNumber?: string;
  nickname?: string | null;
  billingDay?: number;
  maxOverduePeriods?: number;
  status?: 'ACTIVE' | 'SUSPENDED';
}

export interface RegisterPaymentDto {
  paymentMethod: string;
  amount: number;
  paidAt: string;
  notes?: string;
}

export interface RegisterAdvancePaymentDto {
  paymentMethod: string;
  paidAt: string;
  notes?: string;
  /** Último período que vio el cliente: evita cobrar otro mes si la petición se envió dos veces. */
  anchorPeriodId?: string;
}

export interface UpdateBillingPeriodDto {
  paymentMethod?: string;
  amount?: number;
  paidAt?: string;
  notes?: string;
}

export interface SendWhatsAppDto {
  to: string;
  body: string;
}

export interface PublicLookupDto {
  dni: string;
  phone: string;
  turnstileToken?: string;
}

export interface CreatePaymentReportDto {
  dni: string;
  phone: string;
  billingPeriodId: string;
  paymentMethod: string;
  paidAt: string;
  notes?: string;
  turnstileToken?: string;
}

export interface ReviewPaymentReportDto {
  action: 'approve' | 'reject';
  notes?: string;
}
