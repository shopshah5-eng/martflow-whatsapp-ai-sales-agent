import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import db from '../src/db/index.js';
import { CatalogImportService } from '../src/services/catalogImportService.js';
import { isSafePublicUrl } from '../src/services/safeWebsiteFetch.js';

test('CATALOG IMPORTS: Bounded spreadsheet import parses items and generates preview', async () => {
  const orgId = 'imp-test-org-' + Date.now();
  db.tables.organizations = db.tables.organizations || new Map();
  db.tables.products = db.tables.products || new Map();
  db.insert('organizations', { id: orgId, name: 'Import Test Org' });

  // 1. Create a sample CSV
  const csvData = `Product Name,SKU,Price,Specifications
"Industrial CNC Lathe",CNC-100,"₹4,50,000",High-speed metal cutting lathe
"Hydraulic Stamping Press",PRESS-200,"₹2,80,000",50-ton capacity stamping press`;

  const buffer = Buffer.from(csvData, 'utf8');

  // 2. Analyze import
  const preview = await CatalogImportService.analyzeCatalogImport({
    organizationId: orgId,
    type: 'csv',
    filename: 'lathes_and_presses.csv',
    buffer
  });

  assert.equal(preview.ok, true);
  assert.equal(preview.summary.total, 2);
  assert.equal(preview.summary.new, 2);
  assert.equal(preview.summary.exactDuplicates, 0);
  assert.equal(preview.summary.ambiguousMatches, 0);
  assert.equal(preview.items.length, 2);

  // 3. Commit import
  const commitResult = await CatalogImportService.commitCatalogImport({
    organizationId: orgId,
    importId: preview.importId,
    decisions: [
      { id: preview.items[0].id, action: 'create' },
      { id: preview.items[1].id, action: 'create' }
    ]
  });

  assert.equal(commitResult.ok, true);
  assert.equal(commitResult.createdCount, 2);
  assert.equal(commitResult.updatedCount, 0);
  assert.equal(commitResult.skippedCount, 0);

  const stored = db.findScoped('products', orgId);
  assert.equal(stored.length, 2);
  assert.ok(stored.some(p => p.sku === 'CNC-100'));
  assert.ok(stored.some(p => p.sku === 'PRESS-200'));
});

test('CATALOG IMPORTS: Auto-skips exact duplicates and flags ambiguous matches for review', async () => {
  const orgId = 'dup-test-org-' + Date.now();
  db.tables.organizations = db.tables.organizations || new Map();
  db.tables.products = db.tables.products || new Map();
  db.insert('organizations', { id: orgId, name: 'Duplicate Test Org' });

  // Pre-seed an existing product
  db.insert('products', {
    organization_id: orgId,
    name: 'Industrial CNC Lathe',
    sku: 'CNC-100',
    price_raw: '₹4,50,000',
    model_specs: 'Existing specifications',
    is_active: true
  });

  // Incoming CSV contains:
  // 1. Exact duplicate (same name, SKU, price)
  // 2. Ambiguous match (same SKU CNC-100, but different price ₹5,00,000 and name)
  // 3. New product
  const csvData = `Product Name,SKU,Price,Specifications
"Industrial CNC Lathe",CNC-100,"₹4,50,000",Existing specifications
"Upgraded CNC Lathe V2",CNC-100,"₹5,00,000",Upgraded spindle motor
"Band Saw Cutter",SAW-300,"₹75,000",Metal cutting band saw`;

  const preview = await CatalogImportService.analyzeCatalogImport({
    organizationId: orgId,
    type: 'csv',
    filename: 'mixed_catalog.csv',
    buffer: Buffer.from(csvData, 'utf8')
  });

  assert.equal(preview.ok, true);
  assert.equal(preview.summary.total, 3);
  assert.equal(preview.summary.exactDuplicates, 1, 'Should detect 1 exact duplicate');
  assert.equal(preview.summary.ambiguousMatches, 1, 'Should detect 1 ambiguous match');
  assert.equal(preview.summary.new, 1, 'Should detect 1 new product');

  const exactItem = preview.items.find(i => i.status === 'exact_duplicate');
  assert.ok(exactItem);
  assert.equal(exactItem.defaultAction, 'skip', 'Exact duplicates must default to skip');

  const ambigItem = preview.items.find(i => i.status === 'ambiguous_match');
  assert.ok(ambigItem);
  assert.equal(ambigItem.defaultAction, 'skip', 'Ambiguous matches must default to skip until reviewed');

  const newItem = preview.items.find(i => i.status === 'new');
  assert.ok(newItem);
  assert.equal(newItem.defaultAction, 'create');

  // Commit with ambiguous decision: resolve as 'import_as_new'
  const commitResult = await CatalogImportService.commitCatalogImport({
    organizationId: orgId,
    importId: preview.importId,
    decisions: [
      { id: exactItem.id, action: 'skip' },
      { id: ambigItem.id, action: 'import_as_new' },
      { id: newItem.id, action: 'create' }
    ]
  });

  assert.equal(commitResult.createdCount, 2); // ambiguous as new + new item
  assert.equal(commitResult.skippedCount, 1); // exact duplicate skipped
  assert.equal(commitResult.updatedCount, 0); // no existing product was overwritten

  const stored = db.findScoped('products', orgId);
  assert.equal(stored.length, 3);
  // Verify original product was NOT modified
  const original = stored.find(p => p.sku === 'CNC-100');
  assert.equal(original.price_raw, '₹4,50,000');
  assert.equal(original.name, 'Industrial CNC Lathe');
});

test('CATALOG IMPORTS: Rejects files exceeding 5MB and invalid file extensions', async () => {
  const orgId = 'size-test-org-' + Date.now();
  db.tables.organizations = db.tables.organizations || new Map();
  db.insert('organizations', { id: orgId, name: 'Size Test Org' });

  // 6MB buffer
  const bigBuffer = Buffer.alloc(6 * 1024 * 1024, 0x61);

  await assert.rejects(
    async () => {
      await CatalogImportService.analyzeCatalogImport({
        organizationId: orgId,
        type: 'csv',
        filename: 'oversized.csv',
        buffer: bigBuffer
      });
    },
    /exceeds maximum allowed size of 5 MB/
  );

  // Invalid extension
  await assert.rejects(
    async () => {
      await CatalogImportService.analyzeCatalogImport({
        organizationId: orgId,
        type: 'spreadsheet',
        filename: 'malicious.exe',
        buffer: Buffer.from('test', 'utf8')
      });
    },
    /Unsupported spreadsheet format/
  );
});

test('CATALOG IMPORTS: Enforces tenant isolation on import commit', async () => {
  const orgA = 'org-a-' + Date.now();
  const orgB = 'org-b-' + Date.now();
  db.tables.organizations = db.tables.organizations || new Map();
  db.insert('organizations', { id: orgA, name: 'Tenant A' });
  db.insert('organizations', { id: orgB, name: 'Tenant B' });

  const previewA = await CatalogImportService.analyzeCatalogImport({
    organizationId: orgA,
    type: 'csv',
    filename: 'tenant_a.csv',
    buffer: Buffer.from('Product Name,Price\n"Gearbox",₹15000', 'utf8')
  });

  // Attempt to commit Org A's preview for Org B
  await assert.rejects(
    async () => {
      await CatalogImportService.commitCatalogImport({
        organizationId: orgB,
        importId: previewA.importId,
        decisions: [{ id: previewA.items[0].id, action: 'create' }]
      });
    },
    /Cross-tenant import commit denied/
  );
});

test('CATALOG IMPORTS: Website import blocks SSRF for private/internal IPs', async () => {
  assert.equal(await isSafePublicUrl('http://127.0.0.1:8080/products.json'), false);
  assert.equal(await isSafePublicUrl('http://10.0.0.1/products.json'), false);
  assert.equal(await isSafePublicUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(await isSafePublicUrl('http://localhost:3000'), false);

  const orgId = 'ssrf-test-org-' + Date.now();
  await assert.rejects(
    async () => {
      await CatalogImportService.analyzeCatalogImport({
        organizationId: orgId,
        type: 'website',
        websiteUrl: 'http://127.0.0.1:3000/products.json'
      });
    },
    /SSRF blocked/
  );
});

