export interface SkuMasterInput {
  sku_code: string;
  brand_name?: string | null;
  category_code?: string | null;
  model_name?: string | null;
  variant_attributes_json?: any;
  mrp?: number | string | null;
}

export interface VariantMatrixCell {
  skuCode: string;
  mrpPrice: number;
  stockCount: number;
  storageLabel: string;
  colorName: string;
}

export interface GroupedVariantsResult {
  colorSwatches: Array<{
    color_id: string;
    name: string;
    hex: string;
    in_stock: boolean;
    stock_count: number;
    badge: string;
  }>;
  storageVariants: Array<{
    tier: string;
    storage: string;
    mrpPrice: number;
    price: number;
    popular?: boolean;
  }>;
  variantMatrix: Record<string, Record<string, VariantMatrixCell>>;
  totalBranchStock: number;
}

const KNOWN_COLORS: Array<{ name: string; hex: string }> = [
  { name: 'Black Titanium', hex: '#1f2937' },
  { name: 'Desert Titanium', hex: '#c2a68d' },
  { name: 'Natural Titanium', hex: '#9ca3af' },
  { name: 'White Titanium', hex: '#f3f4f6' },
  { name: 'Titanium Black', hex: '#1e293b' },
  { name: 'Titanium Gray', hex: '#64748b' },
  { name: 'Titanium Violet', hex: '#6d28d9' },
  { name: 'Titanium Blue', hex: '#2563eb' },
  { name: 'Titanium Silverblue', hex: '#93c5fd' },
  { name: 'Titanium Jadegreen', hex: '#10b981' },
  { name: 'Space Black', hex: '#111827' },
  { name: 'Space Gray', hex: '#4b5563' },
  { name: 'Platinum Silver', hex: '#cbd5e1' },
  { name: 'Midnight', hex: '#0f172a' },
  { name: 'Starlight', hex: '#e7e5e4' },
  { name: 'Phantom Black', hex: '#18181b' },
  { name: 'Ultramarine', hex: '#3b82f6' },
  { name: 'Teal', hex: '#0d9488' },
  { name: 'Obsidian', hex: '#18181b' },
  { name: 'Porcelain', hex: '#f5f5f4' },
  { name: 'Hazel', hex: '#6b7280' },
  { name: 'Alpine Green', hex: '#3f6212' },
  { name: 'Sierra Blue', hex: '#60a5fa' },
  { name: 'Deep Purple', hex: '#581c87' },
  { name: 'Rose Gold', hex: '#e11d48' },
  { name: 'Emerald', hex: '#059669' },
  { name: 'Silver', hex: '#d1d5db' },
  { name: 'Graphite', hex: '#374151' },
  { name: 'Gold', hex: '#d4af37' },
  { name: 'Blue', hex: '#2563eb' },
  { name: 'Pink', hex: '#ec4899' },
  { name: 'Green', hex: '#16a34a' },
  { name: 'Red', hex: '#dc2626' },
  { name: 'White', hex: '#f8fafc' },
  { name: 'Black', hex: '#18181b' }
];

const SKU_SUFFIX_COLORS: Record<string, { name: string; hex: string }> = {
  BLK: { name: 'Space Black', hex: '#18181b' },
  DES: { name: 'Desert Titanium', hex: '#c2a68d' },
  DESE: { name: 'Desert Titanium', hex: '#c2a68d' },
  NAT: { name: 'Natural Titanium', hex: '#9ca3af' },
  WHT: { name: 'White Titanium', hex: '#f3f4f6' },
  SIL: { name: 'Silver', hex: '#d1d5db' },
  SILV: { name: 'Platinum Silver', hex: '#cbd5e1' },
  PLAT: { name: 'Platinum Silver', hex: '#cbd5e1' },
  BLU: { name: 'Blue', hex: '#2563eb' },
  GRY: { name: 'Space Gray', hex: '#4b5563' },
  GRN: { name: 'Alpine Green', hex: '#3f6212' },
  GLD: { name: 'Gold', hex: '#d4af37' },
  PRP: { name: 'Deep Purple', hex: '#581c87' },
  VIO: { name: 'Titanium Violet', hex: '#6d28d9' },
  RED: { name: 'Crimson Red', hex: '#dc2626' },
  PNK: { name: 'Rose Pink', hex: '#ec4899' },
  ORG: { name: 'Cosmic Orange', hex: '#ea580c' },
  BRZ: { name: 'Titanium Bronze', hex: '#b45309' },
  COP: { name: 'Cosmic Copper', hex: '#b87333' }
};

const HUE_KEYWORDS: Array<{ keys: string[]; hex: string }> = [
  { keys: ['copper', 'bronze', 'terracotta', 'rust'], hex: '#b87333' },
  { keys: ['amber', 'ochre', 'sand', 'champagne', 'gold', 'desert'], hex: '#d4af37' },
  { keys: ['sage', 'olive', 'moss', 'emerald', 'forest', 'mint', 'jade', 'green'], hex: '#3f6212' },
  { keys: ['cobalt', 'navy', 'indigo', 'sapphire', 'azure', 'sky', 'cyan', 'blue', 'teal'], hex: '#1e40af' },
  { keys: ['plum', 'lilac', 'orchid', 'lavender', 'violet', 'purple'], hex: '#7e22ce' },
  { keys: ['crimson', 'burgundy', 'coral', 'ruby', 'rose', 'magenta', 'red', 'pink'], hex: '#be123c' },
  { keys: ['pearl', 'ivory', 'cream', 'chalk', 'snow', 'alabaster', 'white'], hex: '#f5f5f4' },
  { keys: ['obsidian', 'onyx', 'carbon', 'charcoal', 'midnight', 'jet', 'black'], hex: '#18181b' },
  { keys: ['slate', 'graphite', 'titanium', 'steel', 'silver', 'chrome', 'gray', 'grey'], hex: '#64748b' }
];

function hashToMetallicHex(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `hsl(${hue}, 38%, 44%)`;
}

export function resolveHexForColorName(name: string): string {
  const low = String(name || '').toLowerCase();
  const known = KNOWN_COLORS.find((c) => c.name.toLowerCase() === low || low.includes(c.name.toLowerCase()));
  if (known) return known.hex;
  for (const group of HUE_KEYWORDS) {
    if (group.keys.some((k) => low.includes(k))) return group.hex;
  }
  return hashToMetallicHex(low || 'standard');
}

export function deduplicateWords(input: string): string {
  const words = String(input || '').trim().split(/\s+/);
  const out: string[] = [];
  for (const w of words) {
    if (out.length === 0 || out[out.length - 1].toLowerCase() !== w.toLowerCase()) {
      out.push(w);
    }
  }
  return out.join(' ');
}

export function parseStorageTier(text: string): string {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(TB|GB)/i);
  if (!m) return 'Standard';
  return `${m[1]}${m[2].toUpperCase()}`;
}

export function parseColorMeta(
  text: string,
  attrs?: any,
  skuCode?: string
): { colorId: string; name: string; hex: string } {
  const parsedAttrs = typeof attrs === 'string'
    ? (() => { try { return JSON.parse(attrs); } catch { return null; } })()
    : attrs;
  const rawAttrColor = parsedAttrs && typeof parsedAttrs === 'object' ? (parsedAttrs.color || parsedAttrs.colour || parsedAttrs.finish) : null;
  const rawAttrHex = parsedAttrs && typeof parsedAttrs === 'object' ? (parsedAttrs.color_hex || parsedAttrs.hex) : null;

  if (rawAttrColor) {
    const cleanName = deduplicateWords(String(rawAttrColor));
    const hex = rawAttrHex || resolveHexForColorName(cleanName);
    const colorId = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    return { colorId: colorId || 'standard', name: cleanName, hex };
  }

  const candidate = deduplicateWords(String(text || ''));
  const low = candidate.toLowerCase();
  const matched = KNOWN_COLORS.find((c) => low.includes(c.name.toLowerCase()));
  if (matched) {
    const colorId = matched.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    return { colorId, name: matched.name, hex: rawAttrHex || matched.hex };
  }

  if (skuCode) {
    const tokens = String(skuCode).toUpperCase().split(/[-_]/);
    for (let i = tokens.length - 1; i >= 0; i--) {
      const hit = SKU_SUFFIX_COLORS[tokens[i]];
      if (hit) {
        const colorId = hit.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
        return { colorId, name: hit.name, hex: rawAttrHex || hit.hex };
      }
    }
  }

  // Layer 3: Dynamic novel-color extraction after storage tier (e.g. "iPhone 18 Pro Max 512GB Cosmic Copper")
  const afterStorage = candidate.match(/\b\d+(?:\.\d+)?\s*(?:TB|GB)\b\s+([A-Za-z][A-Za-z\s]{2,28})$/i);
  if (afterStorage && afterStorage[1]) {
    const novelName = deduplicateWords(afterStorage[1].trim());
    if (novelName && !/^(pro|max|ultra|plus|mini|ssd|ram|wifi|5g)$/i.test(novelName)) {
      const colorId = novelName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      return { colorId, name: novelName, hex: rawAttrHex || resolveHexForColorName(novelName) };
    }
  }

  return { colorId: 'standard_finish', name: 'Standard Finish', hex: rawAttrHex || '#334155' };
}

export function stripVariantSuffixes(modelName: string): string {
  let clean = deduplicateWords(modelName);
  clean = clean.replace(/\b\d+(?:\.\d+)?\s*(?:TB|GB)\b/gi, ' ');
  for (const c of KNOWN_COLORS) {
    clean = clean.replace(new RegExp(c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
  }
  return deduplicateWords(clean).replace(/[-–/]+$/, '').trim();
}

export function generateKioskAssetIdentity(
  brand: string,
  modelName: string,
  existingIds: string[] = []
): { kioskAssetId: string; productFamilyKey: string; baseModelName: string } {
  const baseModelName = stripVariantSuffixes(modelName) || 'Flagship Device';
  const slug = (s: string) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  const brandSlug = slug(brand || 'imago').split('-')[0] || 'imago';
  const modelSlug = slug(baseModelName);
  const rawBase = `asset-3d-${modelSlug.startsWith(brandSlug) ? modelSlug : `${brandSlug}-${modelSlug}`}`.slice(0, 36);

  const existingSet = new Set(existingIds.map((id) => id.toLowerCase()));
  let kioskAssetId = rawBase;
  let counter = 2;
  while (existingSet.has(kioskAssetId.toLowerCase())) {
    const suffix = `-${counter++}`;
    kioskAssetId = `${rawBase.slice(0, 36 - suffix.length)}${suffix}`;
  }

  const productFamilyKey = `${brand || 'IMAGO'}_${baseModelName}`
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 120);

  return { kioskAssetId, productFamilyKey, baseModelName };
}

export function groupSkusIntoVariants(
  skus: SkuMasterInput[],
  stockBySku: Record<string, number> = {}
): GroupedVariantsResult {
  const filtered = (skus || []).filter((s) => String(s.category_code || '').toUpperCase() !== 'SERVICE_REPAIR');
  const colorMap = new Map<string, { colorId: string; name: string; hex: string; stockCount: number }>();
  const storageMap = new Map<string, { tier: string; mrpPrice: number }>();
  const variantMatrix: Record<string, Record<string, VariantMatrixCell>> = {};
  let totalBranchStock = 0;

  for (const s of filtered) {
    let attrs = s.variant_attributes_json;
    if (typeof attrs === 'string') {
      try { attrs = JSON.parse(attrs); } catch { attrs = null; }
    }
    const storageLabel = String(attrs?.storage || parseStorageTier(s.model_name || s.sku_code));
    const colorMeta = parseColorMeta(s.model_name || s.sku_code, attrs, s.sku_code);
    const stockCount = Math.max(0, Number(stockBySku[s.sku_code] || 0));
    const mrpPrice = Math.max(0, Number(s.mrp || 0));

    totalBranchStock += stockCount;

    const existingColor = colorMap.get(colorMeta.colorId);
    if (existingColor) {
      existingColor.stockCount += stockCount;
    } else {
      colorMap.set(colorMeta.colorId, { ...colorMeta, stockCount });
    }

    const existingStorage = storageMap.get(storageLabel);
    if (!existingStorage || (mrpPrice > 0 && (existingStorage.mrpPrice === 0 || mrpPrice < existingStorage.mrpPrice))) {
      storageMap.set(storageLabel, { tier: storageLabel, mrpPrice });
    }

    if (!variantMatrix[colorMeta.colorId]) variantMatrix[colorMeta.colorId] = {};
    const existingCell = variantMatrix[colorMeta.colorId][storageLabel];
    if (existingCell) {
      existingCell.stockCount += stockCount;
      if (stockCount > 0) {
        existingCell.skuCode = s.sku_code;
      }
      if (mrpPrice > 0 && (existingCell.mrpPrice === 0 || mrpPrice < existingCell.mrpPrice)) {
        existingCell.mrpPrice = mrpPrice;
      }
    } else {
      variantMatrix[colorMeta.colorId][storageLabel] = {
        skuCode: s.sku_code,
        mrpPrice,
        stockCount,
        storageLabel,
        colorName: colorMeta.name
      };
    }
  }

  const colorSwatches = Array.from(colorMap.values()).map((c) => ({
    color_id: c.colorId,
    name: c.name,
    hex: c.hex,
    in_stock: c.stockCount > 0,
    stock_count: c.stockCount,
    badge: c.stockCount > 0 ? `${c.stockCount} In Vault` : 'Out of Stock'
  }));

  const storageVariants = Array.from(storageMap.values()).map((st, idx) => ({
    tier: st.tier,
    storage: st.tier,
    mrpPrice: st.mrpPrice,
    price: st.mrpPrice,
    popular: idx === 0
  }));

  return { colorSwatches, storageVariants, variantMatrix, totalBranchStock };
}
