/**
 * @module database/seeds/seed-oem-bays
 * @description
 * Idempotent schema-guard and seeder for OEM Showroom Compliance Bays
 * (`retail_oem_showroom_bays`) in `imago_footfall_db`.
 *
 * Ensures the `retail_oem_showroom_bays` table exists and upserts canonical
 * Apple, Samsung, OnePlus, and Xiaomi display bays across Indiranagar,
 * Koramangala, and Jayanagar showrooms, linking each bay to `retail_brand_master`.
 *
 * Key exports:
 * - `seedOemBays`: Creates table if needed and upserts `BAY_SEEDS` (also runnable as CLI).
 *
 * Database tables touched:
 * - `imago_footfall_db.retail_oem_showroom_bays`
 * - `imago_footfall_db.retail_brand_master` (read-only lookup)
 *
 * Service dependencies: None (uses local MySQL `pool`).
 */
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';

/**
 * Seed definition for a showroom OEM compliance bay and its audit requirements.
 */
interface BaySeedDef {
  bay_code: string;
  branch_id: string;
  brand_name_match: string;
  oem_program_name: string;
  bay_zone_identifier: string;
  bay_type: 'SHOP_IN_SHOP' | 'EXPERIENCE_TABLE' | 'PRIORITY_WALL' | 'ACCESSORY_WALL' | 'CASH_COUNTER_POSM';
  floor_location: string;
  hero_sku_count_required: number;
  planogram_spec_notes: string;
  approved_emi_partners: string;
  signage_spec: string;
  audit_cadence: 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' | 'QUARTERLY';
  min_passing_score: number;
}

/**
 * Standard four-angle photo checklist required during showroom bay audits.
 */
const DEFAULT_ANGLES = JSON.stringify([
  'Front View',
  'Main OEM Bay',
  'Accessory Wall',
  'Cash Counter'
]);

/**
 * Canonical OEM bay definitions across flagship and metro showrooms.
 */
const BAY_SEEDS: BaySeedDef[] = [
  // Indiranagar Flagship (BR-SH-INDIRA)
  {
    bay_code: 'BAY-IND-APL-01',
    branch_id: 'BR-SH-INDIRA',
    brand_name_match: 'Apple',
    oem_program_name: 'Apple Authorized Shop-in-Shop (SIS)',
    bay_zone_identifier: 'Apple SIS Zone A — Main Atrium',
    bay_type: 'SHOP_IN_SHOP',
    floor_location: 'Ground Floor • Main Entrance Left',
    hero_sku_count_required: 8,
    planogram_spec_notes: 'iPhone 16 Pro Max / Pro lineup centered at 12cm pitch; MacBook Air & iPad Pro flanking; zero third-party stickers on oak tables.',
    approved_emi_partners: 'HDFC EasyEMI, ICICI Bank, Bajaj Finserv, Pine Labs',
    signage_spec: 'Backlit Apple Authorized Reseller Fascia + 4000K Warm Track LEDs',
    audit_cadence: 'WEEKLY',
    min_passing_score: 100
  },
  {
    bay_code: 'BAY-IND-SAM-01',
    branch_id: 'BR-SH-INDIRA',
    brand_name_match: 'Samsung',
    oem_program_name: 'Samsung Galaxy Experience Zone',
    bay_zone_identifier: 'Samsung Galaxy Flagship Bay B1',
    bay_type: 'EXPERIENCE_TABLE',
    floor_location: 'Ground Floor • Center Island Right',
    hero_sku_count_required: 8,
    planogram_spec_notes: 'Galaxy S25 Ultra, Z Fold6 & Z Flip6 live demo stations with Galaxy AI tent cards and Watch Ultra companion risers.',
    approved_emi_partners: 'Samsung Finance+, Bajaj Finserv, HDFC, Pine Labs',
    signage_spec: 'Samsung Blue Edge-Lit Perimeter Wall + Galaxy AI Digital Loop Screen',
    audit_cadence: 'WEEKLY',
    min_passing_score: 100
  },
  {
    bay_code: 'BAY-IND-ONP-01',
    branch_id: 'BR-SH-INDIRA',
    brand_name_match: 'OnePlus',
    oem_program_name: 'OnePlus Priority Experience Bay',
    bay_zone_identifier: 'OnePlus Flagship & Nord Bay C2',
    bay_type: 'PRIORITY_WALL',
    floor_location: 'Ground Floor • East Feature Wall',
    hero_sku_count_required: 6,
    planogram_spec_notes: 'OnePlus 13 & Nord 4 series mounted with active SUPERVOOC charger comparators and clean red acrylic price holders.',
    approved_emi_partners: 'Bajaj Finserv, ICICI, Kotak, Pine Labs',
    signage_spec: 'OnePlus Red LED Brand Header + Illuminated Spec Cards',
    audit_cadence: 'BIWEEKLY',
    min_passing_score: 75
  },
  {
    bay_code: 'BAY-IND-XIA-01',
    branch_id: 'BR-SH-INDIRA',
    brand_name_match: 'Xiaomi',
    oem_program_name: 'Xiaomi Smart Retail & Leica Zone',
    bay_zone_identifier: 'Xiaomi Flagship & Redmi Bay D1',
    bay_type: 'PRIORITY_WALL',
    floor_location: 'First Floor • North Display Spine',
    hero_sku_count_required: 6,
    planogram_spec_notes: 'Xiaomi 15 Leica imaging table with side-by-side Redmi Note 14 Pro+ shelf and Mi Power/Audio peg wall.',
    approved_emi_partners: 'Bajaj Finserv, Home Credit, HDFC, Pine Labs',
    signage_spec: 'Mi Orange Backlit Logo Header + White Acrylic Shelf Strips',
    audit_cadence: 'MONTHLY',
    min_passing_score: 75
  },
  // Koramangala Showroom (BR-SH-KORA)
  {
    bay_code: 'BAY-KOR-APL-01',
    branch_id: 'BR-SH-KORA',
    brand_name_match: 'Apple',
    oem_program_name: 'Apple Authorized Shop-in-Shop (SIS)',
    bay_zone_identifier: 'Apple Experience Table A1 — Koramangala',
    bay_type: 'SHOP_IN_SHOP',
    floor_location: 'Ground Floor • Front Glass Bay',
    hero_sku_count_required: 6,
    planogram_spec_notes: 'iPhone 16 series hero display with MagSafe accessory peg wall and digital pricing placards.',
    approved_emi_partners: 'HDFC EasyEMI, ICICI Bank, Bajaj Finserv, Pine Labs',
    signage_spec: 'Backlit Apple Authorized Reseller Fascia + Neutral White Track Spotlights',
    audit_cadence: 'WEEKLY',
    min_passing_score: 100
  },
  {
    bay_code: 'BAY-KOR-SAM-01',
    branch_id: 'BR-SH-KORA',
    brand_name_match: 'Samsung',
    oem_program_name: 'Samsung Galaxy Experience Zone',
    bay_zone_identifier: 'Samsung Galaxy Flagship Bay B1 — Koramangala',
    bay_type: 'EXPERIENCE_TABLE',
    floor_location: 'Ground Floor • Right Corridor',
    hero_sku_count_required: 6,
    planogram_spec_notes: 'S-Series and Foldables live on security tethers with Samsung Finance+ standee visible at eye level.',
    approved_emi_partners: 'Samsung Finance+, Bajaj Finserv, HDFC, Pine Labs',
    signage_spec: 'Samsung Backlit Blue Wall Panel + Countertop LED Strip',
    audit_cadence: 'BIWEEKLY',
    min_passing_score: 100
  },
  {
    bay_code: 'BAY-KOR-ONP-01',
    branch_id: 'BR-SH-KORA',
    brand_name_match: 'OnePlus',
    oem_program_name: 'OnePlus Priority Experience Bay',
    bay_zone_identifier: 'OnePlus Priority Wall C1 — Koramangala',
    bay_type: 'PRIORITY_WALL',
    floor_location: 'Ground Floor • Rear Wall Left',
    hero_sku_count_required: 5,
    planogram_spec_notes: 'Flagship OnePlus smartphones paired with Buds Pro 3 audio demo pods.',
    approved_emi_partners: 'Bajaj Finserv, HDFC, Pine Labs',
    signage_spec: 'OnePlus Red Acrylic Header + Under-Shelf LEDs',
    audit_cadence: 'MONTHLY',
    min_passing_score: 75
  },
  // Jayanagar Showroom (BR-SH-JAYA)
  {
    bay_code: 'BAY-JAY-APL-01',
    branch_id: 'BR-SH-JAYA',
    brand_name_match: 'Apple',
    oem_program_name: 'Apple Authorized Shop-in-Shop (SIS)',
    bay_zone_identifier: 'Apple Experience Bay A1 — Jayanagar',
    bay_type: 'SHOP_IN_SHOP',
    floor_location: 'Ground Floor • Center Atrium',
    hero_sku_count_required: 6,
    planogram_spec_notes: 'iPhone 16 Pro / Plus hero table with AppleCare+ brochure stand and authorized case wall.',
    approved_emi_partners: 'HDFC EasyEMI, ICICI Bank, Bajaj Finserv',
    signage_spec: 'Backlit Apple Authorized Reseller Fascia + Track Lighting',
    audit_cadence: 'WEEKLY',
    min_passing_score: 100
  },
  {
    bay_code: 'BAY-JAY-SAM-01',
    branch_id: 'BR-SH-JAYA',
    brand_name_match: 'Samsung',
    oem_program_name: 'Samsung Galaxy Experience Zone',
    bay_zone_identifier: 'Samsung Galaxy Zone B1 — Jayanagar',
    bay_type: 'EXPERIENCE_TABLE',
    floor_location: 'Ground Floor • South Window Wall',
    hero_sku_count_required: 6,
    planogram_spec_notes: 'Galaxy S25 Ultra & A56 lineup with active Samsung Finance+ EMI rate cards.',
    approved_emi_partners: 'Samsung Finance+, Bajaj Finserv, HDFC',
    signage_spec: 'Samsung Backlit Wall Signage + LED Shelf Lighting',
    audit_cadence: 'BIWEEKLY',
    min_passing_score: 100
  }
];

/**
 * Ensures `retail_oem_showroom_bays` exists and upserts all canonical OEM bay
 * definitions, resolving `brand_id` against active rows in `retail_brand_master`.
 *
 * @returns Promise that resolves once all matching bays are seeded/updated.
 */
export async function seedOemBays(): Promise<void> {
  // Ensure table exists before upserting (supports standalone execution prior to migrations)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`retail_oem_showroom_bays\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`bay_code\` VARCHAR(40) NOT NULL UNIQUE,
      \`branch_id\` VARCHAR(50) NOT NULL,
      \`brand_id\` VARCHAR(64) NOT NULL,
      \`oem_program_name\` VARCHAR(140) NOT NULL,
      \`bay_zone_identifier\` VARCHAR(160) NOT NULL,
      \`bay_type\` ENUM('SHOP_IN_SHOP', 'EXPERIENCE_TABLE', 'PRIORITY_WALL', 'ACCESSORY_WALL', 'CASH_COUNTER_POSM') NOT NULL DEFAULT 'SHOP_IN_SHOP',
      \`floor_location\` VARCHAR(120) NULL,
      \`hero_sku_count_required\` INT NOT NULL DEFAULT 6,
      \`planogram_spec_notes\` TEXT NULL,
      \`requires_planogram_alignment\` BOOLEAN NOT NULL DEFAULT TRUE,
      \`requires_mrp_price_tags\` BOOLEAN NOT NULL DEFAULT TRUE,
      \`requires_emi_rate_cards\` BOOLEAN NOT NULL DEFAULT TRUE,
      \`approved_emi_partners\` VARCHAR(220) NULL DEFAULT 'Bajaj Finserv, HDFC EasyEMI, Pine Labs',
      \`requires_lighting_signage\` BOOLEAN NOT NULL DEFAULT TRUE,
      \`signage_spec\` VARCHAR(220) NULL DEFAULT 'Backlit OEM Fascia + 4000K Overhead Spotlights',
      \`required_photo_angles\` JSON NULL,
      \`audit_cadence\` ENUM('WEEKLY', 'BIWEEKLY', 'MONTHLY', 'QUARTERLY') NOT NULL DEFAULT 'MONTHLY',
      \`min_passing_score\` INT NOT NULL DEFAULT 100,
      \`is_active\` BOOLEAN NOT NULL DEFAULT TRUE,
      \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (\`brand_id\`) REFERENCES \`retail_brand_master\`(\`id\`) ON DELETE RESTRICT,
      INDEX \`idx_oem_bay_branch\` (\`branch_id\`),
      INDEX \`idx_oem_bay_brand\` (\`brand_id\`),
      INDEX \`idx_oem_bay_active\` (\`is_active\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const [brands]: any = await pool.query('SELECT id, code, name FROM retail_brand_master WHERE is_active = TRUE');
  const brandLookup = new Map<string, { id: string; name: string }>();
  for (const b of brands || []) {
    brandLookup.set(String(b.name).toLowerCase(), { id: b.id, name: b.name });
    brandLookup.set(String(b.code).toLowerCase(), { id: b.id, name: b.name });
  }

  let seeded = 0;
  for (const bay of BAY_SEEDS) {
    // Match brand by exact name/code first, then fall back to substring match
    const match =
      brandLookup.get(bay.brand_name_match.toLowerCase()) ||
      Array.from(brandLookup.values()).find(b =>
        b.name.toLowerCase().includes(bay.brand_name_match.toLowerCase())
      );
    if (!match) {
      console.warn(`[OEM Bays Seed] Skipping ${bay.bay_code}: brand "${bay.brand_name_match}" not found in retail_brand_master`);
      continue;
    }

    await pool.query(
      `INSERT INTO retail_oem_showroom_bays (
        id, bay_code, branch_id, brand_id, oem_program_name, bay_zone_identifier,
        bay_type, floor_location, hero_sku_count_required, planogram_spec_notes,
        requires_planogram_alignment, requires_mrp_price_tags, requires_emi_rate_cards,
        approved_emi_partners, requires_lighting_signage, signage_spec,
        required_photo_angles, audit_cadence, min_passing_score, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, TRUE, TRUE, ?, TRUE, ?, ?, ?, ?, TRUE)
      ON DUPLICATE KEY UPDATE
        oem_program_name = VALUES(oem_program_name),
        bay_zone_identifier = VALUES(bay_zone_identifier),
        bay_type = VALUES(bay_type),
        floor_location = VALUES(floor_location),
        hero_sku_count_required = VALUES(hero_sku_count_required),
        planogram_spec_notes = VALUES(planogram_spec_notes),
        approved_emi_partners = VALUES(approved_emi_partners),
        signage_spec = VALUES(signage_spec),
        required_photo_angles = VALUES(required_photo_angles),
        audit_cadence = VALUES(audit_cadence),
        min_passing_score = VALUES(min_passing_score)`,
      [
        uuidv4(),
        bay.bay_code,
        bay.branch_id,
        match.id,
        bay.oem_program_name,
        bay.bay_zone_identifier,
        bay.bay_type,
        bay.floor_location,
        bay.hero_sku_count_required,
        bay.planogram_spec_notes,
        bay.approved_emi_partners,
        bay.signage_spec,
        DEFAULT_ANGLES,
        bay.audit_cadence,
        bay.min_passing_score
      ]
    );
    seeded++;
  }

  console.log(`[OEM Bays Seed] ✅ Seeded/Updated ${seeded} Showroom OEM Bays linked to retail_brand_master.`);
}

if (require.main === module) {
  seedOemBays()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('[OEM Bays Seed] ❌ Failed:', err);
      process.exit(1);
    });
}
