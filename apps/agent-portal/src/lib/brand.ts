import { tenantBrand } from '@yiji/shared-types';

/** This client's name and logo (ours unless hosting injects another client). */
export const BRAND = tenantBrand();

// index.html names us; another client's tab must carry its own name.
if (typeof document !== 'undefined' && BRAND.productName !== 'Sara CRM') {
  document.title = document.title.replace('Sara CRM', BRAND.productName);
}
