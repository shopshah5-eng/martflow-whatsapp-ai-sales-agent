/**
 * Leadsy AI — Bounded, Secure Catalogue Import Service
 * Handles bounded PDF, spreadsheet (CSV/XLSX), and SSRF-safe website imports
 * with a two-step non-destructive preview: auto-skips exact duplicates, flags ambiguous
 * matches for human review, and never silently overwrites existing products.
 */

import crypto from 'node:crypto';
import stream from 'node:stream';
import path from 'node:path';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import db from '../db/index.js';
import { repository } from '../db/repository.js';
import { invalidateCache } from './aiService.js';
import { safeFetchWebsite, isSafePublicUrl } from './safeWebsiteFetch.js';

const require = createRequire(import.meta.url);
const pdf = require('pdf-parse');

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB maximum
const PREVIEW_EXPIRY_MS = 30 * 60 * 1000;    // 30 minutes TTL
const IMPORT_PREVIEWS = new Map();           // importId -> { organizationId, createdAt, summary, items }

function cleanPreviewStore() {
  const now = Date.now();
  for (const [id, preview] of IMPORT_PREVIEWS.entries()) {
    if (now - preview.createdAt > PREVIEW_EXPIRY_MS) {
      IMPORT_PREVIEWS.delete(id);
    }
  }
}

function normalizeText(str) {
  if (!str) return '';
  return String(str).toLowerCase().replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizePrice(raw) {
  if (!raw) return '';
  return String(raw).replace(/[^\d.,]/g, '').trim();
}

function stripHtml(str) {
  if (!str) return '';
  return String(str).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Extract products from CSV or XLSX buffer
 */
async function extractFromSpreadsheet(buffer, ext) {
  const wb = new ExcelJS.Workbook();
  if (ext === '.csv') {
    const pass = new stream.PassThrough();
    pass.end(buffer);
    await wb.csv.read(pass);
  } else {
    await wb.xlsx.load(buffer);
  }

  const candidateItems = [];

  for (const worksheet of wb.worksheets) {
    if (worksheet.rowCount < 2) continue;
    const headerRow = worksheet.getRow(1);
    const headers = [];
    headerRow.eachCell((cell, colNumber) => {
      headers[colNumber] = String(cell.value || '').trim();
    });

    for (let rowNum = 2; rowNum <= worksheet.rowCount; rowNum++) {
      const row = worksheet.getRow(rowNum);
      const rowObj = {};
      let hasValue = false;
      row.eachCell((cell, colNumber) => {
        const key = headers[colNumber] || `col_${colNumber}`;
        const val = typeof cell.value === 'object' && cell.value !== null && cell.value.text ? cell.value.text : String(cell.value ?? '');
        rowObj[key] = val;
        if (val) hasValue = true;
      });
      if (!hasValue) continue;

      const nameKey = Object.keys(rowObj).find((k) => /name|item|product|title|model|service/i.test(k));
      const skuKey = Object.keys(rowObj).find((k) => /sku|code|item_?id|part_?no|identifier/i.test(k));
      const priceKey = Object.keys(rowObj).find((k) => /price|rate|cost|mrp|amount/i.test(k));
      const specsKey = Object.keys(rowObj).find((k) => /spec|detail|feature|capacity|size|speed|desc/i.test(k));

      const title = String(rowObj[nameKey] || '').trim();
      if (!title || title.length < 2) continue;

      const sku = skuKey && rowObj[skuKey] ? String(rowObj[skuKey]).trim() : '';
      const price = priceKey && rowObj[priceKey] ? String(rowObj[priceKey]).trim() : 'Price on request';
      const specs = specsKey && rowObj[specsKey] ? String(rowObj[specsKey]).trim() : '';

      candidateItems.push({
        name: title.slice(0, 500),
        sku: (sku || `SKU-${crypto.randomBytes(3).toString('hex').toUpperCase()}`).slice(0, 200),
        priceRaw: price.slice(0, 80),
        details: specs.slice(0, 600)
      });
    }
  }

  return candidateItems;
}

/**
 * Extract products from PDF buffer
 */
async function extractFromPdf(buffer, filename) {
  const p = new pdf.PDFParse({ data: buffer });
  const textRes = await p.getText();
  const text = (textRes.text || '').replace(/\r\n/g, '\n');
  const candidateItems = [];

  // Parse structured lines or sections with name, model, price patterns
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  let currentItem = null;

  for (const line of lines) {
    const priceMatch = line.match(/(?:₹|Rs\.?|INR|\$)\s*([0-9,]+(?:\.[0-9]+)?)/i);
    const skuMatch = line.match(/\b(?:SKU|Code|Model|Item)[\s:#-]*([A-Z0-9_-]{3,20})\b/i);

    if (priceMatch || skuMatch) {
      if (currentItem && currentItem.name) {
        candidateItems.push(currentItem);
        currentItem = null;
      }
      const title = line.replace(/(?:₹|Rs\.?|INR|\$)\s*[0-9,]+(?:\.[0-9]+)?/gi, '').replace(/\b(?:SKU|Code|Model|Item)[\s:#-]*[A-Z0-9_-]{3,20}\b/gi, '').trim();
      currentItem = {
        name: (title || path.basename(filename, path.extname(filename))).slice(0, 500),
        sku: skuMatch ? skuMatch[1] : `PDF-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        priceRaw: priceMatch ? priceMatch[0] : 'Price on request',
        details: line.slice(0, 600)
      };
    } else if (currentItem) {
      currentItem.details = `${currentItem.details} ${line}`.slice(0, 600);
      if (currentItem.details.length >= 200) {
        candidateItems.push(currentItem);
        currentItem = null;
      }
    }
  }

  if (currentItem && currentItem.name) {
    candidateItems.push(currentItem);
  }

  // Fallback: if no individual line items were isolated, generate flagship entry from the document title
  if (candidateItems.length === 0) {
    const docTitle = path.basename(filename, path.extname(filename)).replace(/[-_]/g, ' ').trim();
    const priceMatch = text.match(/(?:₹|Rs\.?|INR|\$)\s*([0-9,]+(?:\.[0-9]+)?)/i);
    candidateItems.push({
      name: docTitle.slice(0, 500),
      sku: `PDF-${docTitle.slice(0, 4).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      priceRaw: priceMatch ? priceMatch[0] : 'Contact factory for GST quotation',
      details: text.slice(0, 500).replace(/\s+/g, ' ').trim()
    });
  }

  return candidateItems;
}

/**
 * Extract products from a public website URL using SSRF-safe fetch
 */
async function extractFromWebsite(websiteUrl) {
  const isSafe = await isSafePublicUrl(websiteUrl);
  if (!isSafe) {
    throw new Error('SSRF blocked: website destination is private, loopback, or invalid.');
  }

  const parsed = new URL(websiteUrl);
  const origin = `${parsed.protocol}//${parsed.host}`;
  const candidateItems = [];

  // Attempt 1: Shopify products.json
  try {
    const shopifyRes = await safeFetchWebsite(`${origin}/products.json?limit=250`);
    if (shopifyRes.ok && shopifyRes.text) {
      let data = null;
      try { data = JSON.parse(shopifyRes.text); } catch (_) {}
      if (Array.isArray(data?.products) && data.products.length > 0) {
        for (const p of data.products.slice(0, 200)) {
          const title = (p.title || '').trim();
          if (!title) continue;
          const handle = p.handle || String(p.id);
          const v0 = p.variants?.[0] || {};
          let price_raw = 'Price on request';
          if (v0.price !== undefined && v0.price !== null && v0.price !== '') {
            price_raw = String(v0.price).includes('₹') || String(v0.price).includes('$') ? String(v0.price) : `₹${v0.price}`;
          }
          const isAvail = p.variants?.some(v => v.available !== false) ?? true;
          const shortDesc = stripHtml(p.body_html || '').slice(0, 300).trim();
          const prodUrl = `${origin}/products/${handle}`;
          candidateItems.push({
            name: title.slice(0, 500),
            sku: `WEB-${handle}`.slice(0, 200),
            priceRaw: price_raw.slice(0, 80),
            details: `${isAvail ? '' : '[OUT OF STOCK] '}${shortDesc ? shortDesc + ' ' : ''}Buy link: ${prodUrl}`.slice(0, 600)
          });
        }
      }
    }
  } catch (_) {}

  // Attempt 2: WooCommerce Store API
  if (candidateItems.length === 0) {
    try {
      const wcRes = await safeFetchWebsite(`${origin}/wp-json/wc/store/v1/products?per_page=100`);
      if (wcRes.ok && wcRes.text) {
        let data = null;
        try { data = JSON.parse(wcRes.text); } catch (_) {}
        if (Array.isArray(data) && data.length > 0) {
          for (const p of data.slice(0, 100)) {
            const title = (p.name || '').trim();
            if (!title) continue;
            const handle = p.slug || String(p.id);
            const sym = p.prices?.currency_symbol || '₹';
            const rawVal = p.prices?.price || p.prices?.regular_price;
            let price_raw = 'Price on request';
            if (rawVal) {
              const num = Number(rawVal) / 100;
              price_raw = isNaN(num) ? `₹${rawVal}` : `${sym}${num.toLocaleString('en-IN')}`;
            }
            const shortDesc = stripHtml(p.short_description || p.description || '').slice(0, 300).trim();
            candidateItems.push({
              name: title.slice(0, 500),
              sku: `WEB-${handle}`.slice(0, 200),
              priceRaw: price_raw.slice(0, 80),
              details: `${shortDesc ? shortDesc + ' ' : ''}Buy link: ${p.permalink || `${origin}/?p=${p.id}`}`.slice(0, 600)
            });
          }
        }
      }
    } catch (_) {}
  }

  // Attempt 3: Homepage HTML Schema.org JSON-LD scan
  if (candidateItems.length === 0) {
    const pageRes = await safeFetchWebsite(websiteUrl);
    if (pageRes.ok && pageRes.text) {
      const jsonLdMatches = Array.from(pageRes.text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi));
      for (const jm of jsonLdMatches) {
        try {
          const parsedLd = JSON.parse(jm[1]);
          const items = Array.isArray(parsedLd) ? parsedLd : (parsedLd['@graph'] || [parsedLd]);
          for (const item of items) {
            if (item && (item['@type'] === 'Product' || (Array.isArray(item['@type']) && item['@type'].includes('Product')))) {
              const title = (item.name || '').trim();
              if (!title) continue;
              const offer = Array.isArray(item.offers) ? item.offers[0] : (item.offers || {});
              const priceVal = offer.price;
              const curr = offer.priceCurrency || '₹';
              candidateItems.push({
                name: title.slice(0, 500),
                sku: `WEB-${crypto.createHash('md5').update(title).digest('hex').slice(0, 8)}`,
                priceRaw: priceVal ? `${curr} ${priceVal}`.slice(0, 80) : 'Price on request',
                details: stripHtml(item.description || '').slice(0, 600)
              });
            }
          }
        } catch (_) {}
      }
    }
  }

  return candidateItems;
}

/**
 * Fetch tenant's existing products
 */
async function getExistingProducts(organizationId) {
  const sb = repository.getSupabase();
  if (sb) {
    const { data, error } = await sb.from('products').select('id,name,sku,price_raw,model_specs,category').eq('org_id', organizationId).neq('is_active', false);
    if (error) throw error;
    return data || [];
  }
  return db.findScoped('products', organizationId);
}

export class CatalogImportService {
  /**
   * Analyze an import source and generate a non-destructive preview
   */
  static async analyzeCatalogImport({ organizationId, type, filename = '', buffer = null, websiteUrl = '' }) {
    if (!organizationId) throw new Error('organization_id is required');
    cleanPreviewStore();

    if (buffer && buffer.length > MAX_FILE_SIZE_BYTES) {
      throw new Error(`File exceeds maximum allowed size of 5 MB (${Math.round(buffer.length / 1024 / 1024 * 10) / 10} MB).`);
    }

    let candidates = [];
    if (type === 'spreadsheet' || type === 'csv' || type === 'xlsx') {
      const ext = path.extname(filename).toLowerCase() || (type === 'csv' ? '.csv' : '.xlsx');
      if (ext !== '.csv' && ext !== '.xlsx') {
        throw new Error('Unsupported spreadsheet format. Please upload .csv or .xlsx');
      }
      candidates = await extractFromSpreadsheet(buffer, ext);
    } else if (type === 'pdf') {
      candidates = await extractFromPdf(buffer, filename);
    } else if (type === 'website') {
      if (!websiteUrl || !/^https?:\/\//i.test(websiteUrl)) {
        throw new Error('Please enter a valid website URL starting with http:// or https://');
      }
      candidates = await extractFromWebsite(websiteUrl);
    } else {
      throw new Error(`Unsupported import source type: ${type}`);
    }

    if (candidates.length === 0) {
      throw new Error('No product specifications could be extracted. Check the file or URL structure.');
    }

    const existingProducts = await getExistingProducts(organizationId);

    // Map existing products for fast comparison
    const existingBySku = new Map();
    const existingByName = new Map();
    for (const p of existingProducts) {
      if (p.sku) existingBySku.set(normalizeText(p.sku), p);
      if (p.name) existingByName.set(normalizeText(p.name), p);
    }

    let exactDuplicates = 0;
    let ambiguousMatches = 0;
    let newProducts = 0;

    const analyzedItems = candidates.map((cand, idx) => {
      const normName = normalizeText(cand.name);
      const normSku = normalizeText(cand.sku);
      const normPrice = normalizePrice(cand.priceRaw);

      const matchedBySku = existingBySku.get(normSku);
      const matchedByName = existingByName.get(normName);
      const matched = matchedBySku || matchedByName;

      let status = 'new';
      let action = 'create';
      let matchReason = 'New product to be created';
      let existingRef = null;

      if (matched) {
        existingRef = {
          id: matched.id,
          name: matched.name,
          sku: matched.sku,
          priceRaw: matched.price_raw,
          modelSpecs: matched.model_specs
        };

        const existingNormName = normalizeText(matched.name);
        const existingNormSku = normalizeText(matched.sku);
        const existingNormPrice = normalizePrice(matched.price_raw);

        const isExactMatch = (normName === existingNormName) &&
          (!normSku || !existingNormSku || normSku === existingNormSku) &&
          (normPrice === existingNormPrice);

        if (isExactMatch) {
          status = 'exact_duplicate';
          action = 'skip'; // Automatically skip exact duplicates
          matchReason = `Exact duplicate of existing product "${matched.name}" (${matched.sku || 'No SKU'}). Automatically skipped.`;
          exactDuplicates++;
        } else {
          status = 'ambiguous_match';
          action = 'skip'; // Default to safe skip until user chooses overwrite or import_as_new
          matchReason = `Ambiguous match with existing product "${matched.name}" (${matched.sku || 'No SKU'}). Requires review.`;
          ambiguousMatches++;
        }
      } else {
        newProducts++;
      }

      return {
        id: `cand_${idx}`,
        name: cand.name,
        sku: cand.sku,
        priceRaw: cand.priceRaw,
        details: cand.details,
        status,
        defaultAction: action,
        matchReason,
        existingProduct: existingRef
      };
    });

    const importId = `imp_${crypto.randomUUID()}`;
    const preview = {
      importId,
      organizationId,
      createdAt: Date.now(),
      summary: {
        total: analyzedItems.length,
        new: newProducts,
        exactDuplicates,
        ambiguousMatches
      },
      items: analyzedItems
    };

    IMPORT_PREVIEWS.set(importId, preview);

    return {
      ok: true,
      importId,
      summary: preview.summary,
      items: analyzedItems,
      notice: 'Exact duplicates are skipped automatically. Ambiguous matches require your decision to overwrite, skip, or create as a new SKU.'
    };
  }

  /**
   * Commit verified items from an analyzed import preview
   */
  static async commitCatalogImport({ organizationId, importId, decisions = [], actorId = null }) {
    if (!organizationId) throw new Error('organization_id is required');
    if (!importId) throw new Error('importId is required');

    const preview = IMPORT_PREVIEWS.get(importId);
    if (!preview) {
      throw new Error('Import preview has expired or was already committed. Please upload or analyze again.');
    }
    if (preview.organizationId !== organizationId) {
      throw new Error('Cross-tenant import commit denied.');
    }

    const decisionMap = new Map();
    for (const d of decisions) {
      if (d && d.id) decisionMap.set(d.id, d.action);
    }

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    const sb = repository.getSupabase();

    for (const item of preview.items) {
      const chosenAction = decisionMap.get(item.id) || item.defaultAction || 'skip';

      if (chosenAction === 'skip') {
        skippedCount++;
        continue;
      }

      if (chosenAction === 'overwrite') {
        if (!item.existingProduct?.id) {
          skippedCount++;
          continue;
        }

        const updates = {
          name: item.name,
          price_raw: item.priceRaw,
          model_specs: item.details,
          updated_at: new Date().toISOString()
        };

        if (sb) {
          const { error } = await sb.from('products').update(updates).eq('id', item.existingProduct.id).eq('org_id', organizationId);
          if (error) throw error;
        } else {
          db.updateScoped('products', item.existingProduct.id, organizationId, updates);
        }
        updatedCount++;
      } else if (chosenAction === 'create' || chosenAction === 'import_as_new') {
        let finalSku = item.sku;
        if (chosenAction === 'import_as_new' && item.existingProduct) {
          finalSku = `${item.sku}-NEW-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        }

        const newProduct = {
          name: item.name,
          sku: finalSku,
          price_raw: item.priceRaw,
          model_specs: item.details,
          category: 'Commercial Products',
          is_active: true
        };

        if (sb) {
          const { error } = await sb.from('products').insert({
            ...newProduct,
            org_id: organizationId
          });
          if (error) throw error;
        } else {
          db.insert('products', {
            ...newProduct,
            organization_id: organizationId
          });
        }
        createdCount++;
      }
    }

    IMPORT_PREVIEWS.delete(importId);
    invalidateCache(organizationId);

    return {
      ok: true,
      importId,
      createdCount,
      updatedCount,
      skippedCount,
      totalProcessed: createdCount + updatedCount + skippedCount
    };
  }
}

export default CatalogImportService;

