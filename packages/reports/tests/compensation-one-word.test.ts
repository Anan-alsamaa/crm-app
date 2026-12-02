import { describe, it, expect } from 'vitest';
import { matchesTicketFilter, type FilterableTicketRow } from '../src/ticket-filter.js';
import { importedCompensation } from '../src/import-csv.js';

/**
 * Ticket breakdown's Compensation filter: Any / Compensated / Not compensated
 * (owner, 2 Dec 2026: "no need the users names"). It used to match the stored
 * word, so "Was compensated" and agents' names were options of their own and
 * November showed 0 for "Was compensated".
 */
const row = (compensation: string, couponCode = ''): FilterableTicketRow => ({
  date: '2026-11-05',
  complaintType: '',
  customerMobile: '',
  orderNumber: '',
  restaurantName: '',
  complaintDescription: '',
  responseDesc: '',
  complaintStatus: '',
  agent: '',
  brand: '',
  city: '',
  serviceType: '',
  complaintSource: '',
  compensation,
  couponCode,
});

describe('the Compensation filter', () => {
  it('finds a compensated ticket however it was worded, or by its coupon', () => {
    const want = { compensation: 'Compensated' };
    expect(matchesTicketFilter(row('Compensated'), want)).toBe(true);
    expect(matchesTicketFilter(row('Was compensated'), want)).toBe(true);
    expect(matchesTicketFilter(row('', 'OPS-1'), want)).toBe(true);
    expect(matchesTicketFilter(row('Not Compensated'), want)).toBe(false);
  });

  it('Not compensated is the rest', () => {
    const want = { compensation: 'Not Compensated' };
    expect(matchesTicketFilter(row('Not Compensated'), want)).toBe(true);
    expect(matchesTicketFilter(row(''), want)).toBe(true);
    expect(matchesTicketFilter(row('Compensated'), want)).toBe(false);
  });
});

describe('an imported compensation cell', () => {
  it('becomes one of the list words, or nothing', () => {
    expect(importedCompensation('Was compensated')).toBe('Compensated');
    expect(importedCompensation('was not compensated')).toBe('Not Compensated');
    expect(importedCompensation('Not Compensated')).toBe('Not Compensated');
    expect(importedCompensation('Nada')).toBeNull();
    expect(importedCompensation('')).toBeNull();
  });
});
