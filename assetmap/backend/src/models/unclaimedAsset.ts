import { pool } from '../db/connection';

export interface UnclaimedAsset {
  id: string;
  userId: string;
  type: string;
  estimatedValue: number;
  sourceInstitution: string;
  status: 'Identified' | 'Recovery in Progress' | 'Recovered' | 'Ignored';
  createdAt?: string;
}

export const UnclaimedAssetModel = {
  async findByUserId(userId: string): Promise<UnclaimedAsset[]> {
    if (process.env.MOCK_MODE === 'true') {
      return [
        {
          id: 'mock-ua-1',
          userId,
          type: 'Provident Fund (EPFO)',
          estimatedValue: 250000,
          sourceInstitution: 'Previous Employer XYZ Pvt Ltd',
          status: 'Identified',
          createdAt: new Date().toISOString()
        },
        {
          id: 'mock-ua-2',
          userId,
          type: 'Forgotten Mutual Fund',
          estimatedValue: 75000,
          sourceInstitution: 'HDFC AMC',
          status: 'Identified',
          createdAt: new Date().toISOString()
        }
      ];
    }
    
    // The findings of the user's latest completed search (each search stores its own copy, see
    // services/unclaimedAssets.ts); both tables belong to legacy and its eraser deletes them.
    const result = await pool.query(
      `SELECT f.id, f.user_id, f.source, f.asset_type, f.company_name,
              f.amount_paise::text AS amount_paise, f.is_claimed, f.created_at
         FROM unclaimed_assets_found f
        WHERE f.user_id = $1
          AND f.search_id = (
                SELECT r.id FROM unclaimed_search_requests r
                 WHERE r.user_id = $1 AND r.search_status = 'completed'
                 ORDER BY r.completed_at DESC NULLS LAST, r.created_at DESC
                 LIMIT 1)
        ORDER BY f.amount_paise DESC NULLS LAST, f.id`,
      [userId]
    );
    return result.rows.map(mapRow);
  },
  
  async findById(id: string): Promise<UnclaimedAsset | null> {
      if (process.env.MOCK_MODE === 'true') {
        if (id === 'mock-ua-1') {
            return {
              id: 'mock-ua-1',
              userId: 'mock-user',
              type: 'Provident Fund (EPFO)',
              estimatedValue: 250000,
              sourceInstitution: 'Previous Employer XYZ Pvt Ltd',
              status: 'Identified',
              createdAt: new Date().toISOString()
            }
        }
        if (id === 'mock-ua-2') {
            return {
              id: 'mock-ua-2',
              userId: 'mock-user',
              type: 'Forgotten Mutual Fund',
              estimatedValue: 75000,
              sourceInstitution: 'HDFC AMC',
              status: 'Identified',
              createdAt: new Date().toISOString()
            }
        }
        return null;
      }
      return null;
  }
};

const SOURCE_LABELS: Record<string, string> = {
  iepf: 'IEPF',
  epfo: 'EPFO',
  irdai_insurance: 'IRDAI',
  rbi_unclaimed: 'RBI UDGAM',
  npci: 'NPCI',
};

export function mapRow(row: any): UnclaimedAsset {
  const label = SOURCE_LABELS[row.source] ?? row.source;
  return {
    id: row.id,
    userId: row.user_id,
    type: row.asset_type ?? label,
    estimatedValue: row.amount_paise == null ? 0 : Number(row.amount_paise) / 100,
    sourceInstitution: row.company_name ?? label,
    status: row.is_claimed ? 'Recovered' : 'Identified',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}
