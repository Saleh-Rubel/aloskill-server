/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { config } from '../../config/env.js';
import {
  createSteadfastConsignment,
  getSteadfastStatusByTrackingCode,
} from '../steadfastCourier.service.js';
import type { CourierCode } from './courier.logic.js';

export type ConsignmentInput = {
  invoice: string;
  recipientName: string;
  recipientPhone: string;
  recipientAddress: string;
  codAmount: number;
  note?: string;
  itemDescription?: string;
  totalLot?: number;
};

/** What the order cares about from a courier's own status text. */
export type CourierProgress = 'processing' | 'shipped' | 'out_for_delivery' | 'delivered' | 'cancelled' | 'unknown';

export type CourierAdapter = {
  label: string;
  /** False until the courier's merchant API has been built and tested here. */
  integrated: boolean;
  configured: () => boolean;
  createConsignment: (input: ConsignmentInput) => Promise<{ consignmentId: string; trackingCode: string; status: string }>;
  getStatus: (trackingCode: string) => Promise<string>;
  progress: (status: string) => CourierProgress;
};

const steadfastProgress: Record<string, CourierProgress> = {
  in_review: 'processing',
  hold: 'processing',
  pending: 'shipped',
  delivered_approval_pending: 'out_for_delivery',
  partial_delivered_approval_pending: 'out_for_delivery',
  cancelled_approval_pending: 'cancelled',
  delivered: 'delivered',
  partial_delivered: 'delivered',
  cancelled: 'cancelled',
};

const notIntegrated = (label: string): CourierAdapter => ({
  label,
  integrated: false,
  configured: () => false,
  createConsignment: () => Promise.reject(new Error(`${label} is not connected yet.`)),
  getStatus: () => Promise.reject(new Error(`${label} is not connected yet.`)),
  progress: () => 'unknown',
});

/**
 * Pathao and RedX are listed so admins can see them, but they cannot be turned
 * on until their merchant APIs are integrated from the official docs.
 */
export const COURIERS: Record<CourierCode, CourierAdapter> = {
  STEADFAST: {
    label: 'Steadfast',
    integrated: true,
    configured: () => Boolean(config.STEADFAST_API_KEY && config.STEADFAST_SECRET_KEY),
    createConsignment: async input => {
      const c = await createSteadfastConsignment(input);
      return { consignmentId: String(c.consignment_id), trackingCode: c.tracking_code, status: c.status };
    },
    getStatus: code => getSteadfastStatusByTrackingCode(code),
    progress: status => steadfastProgress[status] ?? 'unknown',
  },
  PATHAO: notIntegrated('Pathao'),
  REDX: notIntegrated('RedX'),
};

export const courierAdapter = (code: string | null | undefined): CourierAdapter =>
  code && code in COURIERS ? COURIERS[code as CourierCode] : COURIERS.STEADFAST;
