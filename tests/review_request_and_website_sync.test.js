process.env.NODE_ENV = 'test';
process.env.USE_LOCAL_DB = 'true';

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import apiRouter from '../src/routes/api.js';
import db from '../src/db/index.js';
import { createSessionToken } from '../src/auth/authService.js';
import { FollowUpService } from '../src/services/followUpService.js';
import { ReviewRequestService, REVIEW_STATUSES } from '../src/services/reviewRequestService.js';
import { validateProductImageUrl } from '../src/routes/growthFeatures.js';

function createTestAccount(name, role = 'owner') {
  const org = db.insert('organizations', { name });
  const user = db.insert('profiles', { org_id: org.id, role });
  db.insert('organization_members', { user_id: user.id, organization_id: org.id, role });
  return { org, user, token: createSessionToken(user.id, org.id, role) };
}

test('PRODUCT IMAGE URL: Validates secure HTTPS images and blocks SSRF, credentials and unsafe files', async () => {
  // Safe HTTPS public images
  assert.equal(await validateProductImageUrl('https://example.com/catalog/shirt.jpg'), true);
  assert.equal(await validateProductImageUrl('https://example.com/photo-test.png'), true);
  assert.equal(await validateProductImageUrl('https://example.com/products/fabric.webp'), true);
  assert.equal(await validateProductImageUrl('https://example.com/logo.avif'), true);

  // Insecure protocol
  assert.equal(await validateProductImageUrl('http://example.com/shirt.jpg'), false);

  // SSRF attempts: private / local / metadata IPs
  assert.equal(await validateProductImageUrl('https://localhost/shirt.jpg'), false);
  assert.equal(await validateProductImageUrl('https://127.0.0.1/shirt.jpg'), false);
  assert.equal(await validateProductImageUrl('https://10.0.0.1/shirt.jpg'), false);
  assert.equal(await validateProductImageUrl('https://192.168.1.1/shirt.jpg'), false);
  assert.equal(await validateProductImageUrl('https://172.16.0.1/shirt.jpg'), false);
  assert.equal(await validateProductImageUrl('https://169.254.169.254/meta-data.jpg'), false);

  // URLs with credentials or ports
  assert.equal(await validateProductImageUrl('https://admin:pass@example.com/pic.jpg'), false);
  assert.equal(await validateProductImageUrl('https://example.com:8080/pic.jpg'), false);

  // Disallowed extensions / malicious formats
  assert.equal(await validateProductImageUrl('https://example.com/payload.exe'), false);
  assert.equal(await validateProductImageUrl('https://example.com/exploit.php'), false);
  assert.equal(await validateProductImageUrl('https://example.com/index.html'), false);
  assert.equal(await validateProductImageUrl('https://example.com/'), false);
  assert.equal(await validateProductImageUrl('not-a-url'), false);
});

test('REVIEW REQUEST TEMPLATE: Strictly neutral, no review-gating, includes business name and opt-out instructions', () => {
  const msg = ReviewRequestService.formatReviewMessage({
    businessName: 'Shah Textiles',
    reviewUrl: 'https://g.page/r/shahtextiles/review',
    customerName: 'Aarav'
  });

  assert.ok(msg.includes('Hello Aarav,'));
  assert.ok(msg.includes('thank you for doing business with Shah Textiles'));
  assert.ok(msg.includes('https://g.page/r/shahtextiles/review'));
  assert.ok(msg.includes('Reply STOP to opt out of future notifications.'));

  // Ensure no review gating or conditional incentives
  assert.ok(!msg.includes('5 star'));
  assert.ok(!msg.includes('discount'));
  assert.ok(!msg.includes('gift'));
  assert.ok(!msg.includes('if you had a bad experience'));
});

test('REVIEW REQUEST DISPATCH: Enforces confirmed deal, opt-out checking, dry-run, and atomic delivery', async () => {
  db.persist = () => {};
  const owner = createTestAccount('Review Dispatch Org');

  // Configure review settings
  db.insert('review_request_settings', {
    org_id: owner.org.id,
    review_url: 'https://g.page/r/review-dispatch/review',
    enabled: true
  });

  // Create lead in converted state
  const lead = db.insert('leads', {
    org_id: owner.org.id,
    organization_id: owner.org.id,
    buyer_phone: '9876543210',
    buyer_name: 'Priya Patel',
    status: 'converted'
  });

  // 1. Prepare review request
  const prep = await ReviewRequestService.prepareRequest({
    orgId: owner.org.id,
    leadId: lead.id,
    userId: owner.user.id,
    consentConfirmed: true,
    dealConfirmed: true
  });

  assert.equal(prep.ok, true);
  assert.equal(prep.request.status, REVIEW_STATUSES.QUEUED);
  assert.equal(prep.request.buyer_phone, '919876543210');

  // 2. Dry-run dispatch
  const dryRunRes = await ReviewRequestService.dispatchRequest({
    orgId: owner.org.id,
    requestId: prep.request.id,
    dryRun: true
  });
  assert.equal(dryRunRes.ok, true);
  assert.equal(dryRunRes.dryRun, true);
  assert.ok(dryRunRes.message.includes('https://g.page/r/review-dispatch/review'));

  // Verify status is still queued after dry run
  const reqAfterDryRun = db.findById('review_request_queue', prep.request.id);
  assert.equal(reqAfterDryRun.status, REVIEW_STATUSES.QUEUED);

  // 3. Dispatch with mock active WhatsApp socket
  let sentJid = null;
  let sentPayload = null;
  const mockSock = {
    sendMessage: async (jid, payload) => {
      sentJid = jid;
      sentPayload = payload;
      return { status: 200 };
    }
  };

  const dispatchRes = await ReviewRequestService.dispatchRequest({
    orgId: owner.org.id,
    requestId: prep.request.id,
    activeSock: mockSock,
    dryRun: false
  });

  assert.equal(dispatchRes.ok, true);
  assert.equal(dispatchRes.status, REVIEW_STATUSES.DELIVERED);
  assert.equal(sentJid, '919876543210@s.whatsapp.net');
  assert.ok(sentPayload.text.includes('Priya Patel'));
  assert.ok(sentPayload.text.includes('Review Dispatch Org'));

  // Verify record in DB is updated to delivered
  const deliveredRecord = db.findById('review_request_queue', prep.request.id);
  assert.equal(deliveredRecord.status, REVIEW_STATUSES.DELIVERED);
  assert.ok(deliveredRecord.delivered_at);

  // 4. Repeated dispatch is idempotent
  const repeatDispatch = await ReviewRequestService.dispatchRequest({
    orgId: owner.org.id,
    requestId: prep.request.id,
    activeSock: mockSock
  });
  assert.equal(repeatDispatch.alreadyDelivered, true);
});

test('INBOUND STOP KEYWORD: Automatically opts out customer and cancels pending review requests', async () => {
  db.persist = () => {};
  const owner = createTestAccount('OptOut Test Org');

  db.insert('review_request_settings', {
    org_id: owner.org.id,
    review_url: 'https://g.page/r/optout-test/review',
    enabled: true
  });

  const lead = db.insert('leads', {
    org_id: owner.org.id,
    organization_id: owner.org.id,
    buyer_phone: '9876543299',
    buyer_name: 'Rohit Verma',
    status: 'converted'
  });

  const prep = await ReviewRequestService.prepareRequest({
    orgId: owner.org.id,
    leadId: lead.id,
    userId: owner.user.id,
    consentConfirmed: true,
    dealConfirmed: true
  });

  assert.equal(prep.request.status, REVIEW_STATUSES.QUEUED);

  // Customer sends inbound "STOP" message
  const optedOut = FollowUpService.handleInboundMessage(owner.org.id, '919876543299', 'Please STOP sending me messages');
  assert.equal(optedOut, true);

  // Verify customer is marked opted out
  const isOpted = await FollowUpService.isCustomerOptedOut(owner.org.id, '919876543299');
  assert.equal(isOpted, true);

  // Verify review request queue record transitioned to cancelled_opt_out
  const cancelledRecord = db.findById('review_request_queue', prep.request.id);
  assert.equal(cancelledRecord.status, REVIEW_STATUSES.CANCELLED_OPT_OUT);

  // Attempting to dispatch a cancelled_opt_out request fails closed
  await assert.rejects(
    async () => {
      await ReviewRequestService.dispatchRequest({
        orgId: owner.org.id,
        requestId: prep.request.id
      });
    },
    (err) => err.statusCode === 409
  );
});

test('WEBSITE INTEGRATION: Product creation, SSRF validation, conflict detection, and conflict check batch', async () => {
  db.persist = () => {};
  const agency = createTestAccount('Website Agency', 'admin');
  const client = createTestAccount('Client Store', 'owner');

  // Grant agency catalog access to client store
  db.insert('catalog_management_grants', {
    user_id: agency.user.id,
    org_id: client.org.id
  });

  // Pre-populate an existing product
  db.insert('products', {
    id: 'prod_existing_1',
    org_id: client.org.id,
    sku: 'SKU-SHIRT-01',
    name: 'Cotton Casual Shirt',
    price_raw: '₹799',
    is_active: true
  });

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;

  async function call(path, method = 'GET', body = null, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, data: await res.json() };
  }

  try {
    // 1. Issue website key as authorized agency admin
    const keyRes = await call(
      '/website-integration/key',
      'POST',
      { orgId: client.org.id },
      { authorization: `Bearer ${agency.token}` }
    );
    assert.equal(keyRes.status, 200);
    const siteKey = keyRes.data.key;
    const siteHeader = { 'x-website-key': siteKey };

    // 2. Reject product creation with SSRF image
    const ssrfProduct = await call(
      '/website-integration/products',
      'POST',
      {
        name: 'Malicious Image Shirt',
        sku: 'SKU-BAD-IMG',
        image_url: 'http://127.0.0.1/private.png'
      },
      siteHeader
    );
    assert.equal(ssrfProduct.status, 400);

    // 3. Reject product creation with conflicting SKU
    const skuConflict = await call(
      '/website-integration/products',
      'POST',
      {
        name: 'Another Name',
        sku: 'SKU-SHIRT-01'
      },
      siteHeader
    );
    assert.equal(skuConflict.status, 409);

    // 4. Reject product creation with conflicting Name
    const nameConflict = await call(
      '/website-integration/products',
      'POST',
      {
        name: 'Cotton Casual Shirt',
        sku: 'SKU-DIFF-02'
      },
      siteHeader
    );
    assert.equal(nameConflict.status, 409);

    // 5. Successful creation with valid safe image
    const createRes = await call(
      '/website-integration/products',
      'POST',
      {
        name: 'Linen Summer Trousers',
        sku: 'SKU-PANT-01',
        category: 'Apparel',
        price_raw: '₹1,299',
        image_url: 'https://images.unsplash.com/photo-trousers.jpg'
      },
      siteHeader
    );
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.product.name, 'Linen Summer Trousers');
    assert.equal(createRes.data.product.sku, 'SKU-PANT-01');

    // 6. Test conflict-check batch endpoint
    const batchCheck = await call(
      '/website-integration/conflict-check',
      'POST',
      {
        items: [
          { sku: 'SKU-SHIRT-01', name: 'Cotton Casual Shirt', price_raw: '₹799' }, // Exact duplicate
          { sku: 'SKU-SHIRT-01', name: 'Altered Shirt Name', price_raw: '₹899' },  // Ambiguous match (SKU conflict)
          { sku: 'SKU-NEW-JACKET', name: 'Winter Denim Jacket', price_raw: '₹2,499' } // New item
        ]
      },
      siteHeader
    );

    assert.equal(batchCheck.status, 200);
    assert.equal(batchCheck.data.summary.total, 3);
    assert.equal(batchCheck.data.summary.exactDuplicates, 1);
    assert.equal(batchCheck.data.summary.ambiguousMatches, 1);
    assert.equal(batchCheck.data.summary.newItems, 1);
    assert.equal(batchCheck.data.items[0].status, 'exact_duplicate');
    assert.equal(batchCheck.data.items[1].status, 'ambiguous_match');
    assert.equal(batchCheck.data.items[2].status, 'new');

  } finally {
    await new Promise((r) => server.close(r));
  }
});
