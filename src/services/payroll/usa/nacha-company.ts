import { z } from 'zod';
import { boundedString } from '../../../utils/zod-compat.js';

// MNE-001-1348 (#1533) · What the bank gave the company that pays, as the
// deposit file needs it: `company_info` in POST /v1/payroll/nacha and the
// --file of `pay-run deposit generate`. One schema for both, so a field that
// is missing or malformed is named before a run is read.
export const nachaCompanySchema = z
  .object({
    // The record holds ten characters: nine digits, with or without the space on their left.
    immediate_destination: z.string().regex(/^ ?\d{9}$/),
    immediate_origin: boundedString({ min: 1, max: 10 }),
    company_name: boundedString({ min: 1 }),
    company_identification: boundedString({ min: 1, max: 10 }),
    odfi_routing: z.string().regex(/^\d{8,9}$/),
    // Accepted and not read: the file takes the pay date of the run.
    effective_entry_date: z.string().optional(),
    company_descriptive_date: boundedString({ max: 6 }).optional(),
  })
  .strict();

export type NachaCompanyInfo = z.infer<typeof nachaCompanySchema>;
