import { describe, it, expect } from '../testFramework';
import { mapFIType, toSetuFiTypes } from '../../src/services/accountAggregator';

// The fiTypes of a Setu consent request. One type Setu refuses fails the whole consent
// ("Invalid FIType"): on our product that was INSURANCE_POLICIES, while LIFE_INSURANCE and
// GENERAL_INSURANCE were accepted (sandbox, 2026-12-09).
export function registerSetuFiTypesTests() {
  describe('Setu consent fiTypes', () => {
    it('asks for life and general insurance, never INSURANCE_POLICIES', () => {
      const out = toSetuFiTypes(['DEPOSIT', 'EQUITY', 'MUTUAL_FUND', 'INSURANCE_POLICIES', 'NPS', 'GSTN']);
      expect(out.join(',')).toBe('DEPOSIT,EQUITIES,MUTUAL_FUNDS,LIFE_INSURANCE,GENERAL_INSURANCE,NPS,GSTR1_3B');
      expect(out.includes('INSURANCE_POLICIES')).toBe(false);
    });

    it('drops types Setu does not carry and repeats none', () => {
      expect(toSetuFiTypes(['LAND_RECORDS']).length).toBe(0);
      expect(toSetuFiTypes(['DEPOSIT', 'DEPOSIT', 'LAND_RECORDS']).join(',')).toBe('DEPOSIT');
    });

    it('reads life and general insurance data back as insurance', () => {
      expect(mapFIType('LIFE_INSURANCE')).toBe('INSURANCE_POLICIES');
      expect(mapFIType('GENERAL_INSURANCE')).toBe('INSURANCE_POLICIES');
    });
  });
}
