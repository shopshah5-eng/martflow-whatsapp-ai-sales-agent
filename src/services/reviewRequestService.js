/**
 * Leadsy AI — Review Request Service
 * 
 * Safety, Compliance & Privacy Guarantees:
 * 1. Confirmed Deals Only: Requests may only be prepared or dispatched for leads with status 'converted', 'won', or 'completed'.
 * 2. Explicit Consent & Attestation: Requires recorded operator confirmation with user ID and timestamp.
 * 3. Durable Opt-Outs: Checks opt-out ledgers before dispatch. If a customer sent 'STOP' or opted out, the request is permanently cancelled.
 * 4. Strict Deduplication: At most ONE review request ever per customer phone per workspace.
 * 5. WhatsApp Neutral Template Rules:
 *    - Strictly neutral invitation without incentives, discounts, compensation, or conditional gifts.
 *    - Strictly no sentiment filtering or review gating (e.g. no "rate 5 stars on Google, or message us privately").
 *    - Explicit business identification and opt-out instructions ("Reply STOP to opt out").
 * 6. Atomic Durable Claims: Prevents concurrent worker double-sends.
 * 7. Fail-Closed Error Handling: Ambiguous network or provider errors are flagged without blind retries.
 */

import crypto from 'crypto';
import db from '../db/index.js';
import { repository } from '../db/repository.js';
import { FollowUpService } from './followUpService.js';
import { normalizeIndianPhone, maskPhone } from './takeoverService.js';
import { validateReviewUrl } from '../routes/growthFeatures.js';

export const REVIEW_STATUSES = {
  AWAITING_SETUP: 'awaiting_delivery_setup',
  QUEUED: 'queued',
  SENDING: 'sending',
  DELIVERED: 'delivered',
  FAILED: 'failed',
  UNCERTAIN_DELIVERY: 'uncertain_delivery',
  CANCELLED_OPT_OUT: 'cancelled_opt_out',
  CANCELLED_DEAL_INVALID: 'cancelled_deal_invalid'
};

export class ReviewRequestService {
  /**
   * Format a neutral, compliant review request message according to WhatsApp policies.
   */
  static formatReviewMessage({ businessName, reviewUrl, customerName }) {
    const greeting = customerName ? `Hello ${customerName.trim()},` : 'Hello,';
    const company = businessName ? businessName.trim() : 'our team';

    return (
      `${greeting} thank you for doing business with ${company}.\n\n` +
      `We would appreciate your honest feedback on your experience. ` +
      `If you have a moment, please leave us a review here:\n${reviewUrl}\n\n` +
      `Your feedback helps us improve our service. Thank you!\n\n` +
      `Reply STOP to opt out of future notifications.`
    );
  }

  /**
   * Synchronously cancel pending review requests in local memory DB upon receiving an opt-out.
   */
  static cancelOnOptOutSync(orgId, phone) {
    const cleanPhone = normalizeIndianPhone(phone);
    if (!orgId || !cleanPhone) return { cancelled: 0 };
    const records = db.find('review_request_queue', (r) =>
      r.org_id === orgId &&
      r.buyer_phone === cleanPhone &&
      [REVIEW_STATUSES.AWAITING_SETUP, REVIEW_STATUSES.QUEUED, REVIEW_STATUSES.SENDING].includes(r.status)
    );
    let cancelledCount = 0;
    for (const rec of records) {
      db.update('review_request_queue', rec.id, {
        status: REVIEW_STATUSES.CANCELLED_OPT_OUT,
        updated_at: new Date().toISOString()
      });
      cancelledCount++;
    }
    return { cancelled: cancelledCount };
  }

  /**
   * Cancel any pending review requests for a customer upon receiving an opt-out (e.g. "STOP").
   */
  static async cancelOnOptOut(orgId, phone) {
    const cleanPhone = normalizeIndianPhone(phone);
    if (!orgId || !cleanPhone) return { cancelled: 0 };

    let cancelledCount = 0;
    const sb = repository.getSupabase();
    if (sb) {
      try {
        const { data, error } = await sb
          .from('review_request_queue')
          .update({
            status: REVIEW_STATUSES.CANCELLED_OPT_OUT,
            updated_at: new Date().toISOString()
          })
          .eq('org_id', orgId)
          .eq('buyer_phone', cleanPhone)
          .in('status', [REVIEW_STATUSES.AWAITING_SETUP, REVIEW_STATUSES.QUEUED, REVIEW_STATUSES.SENDING])
          .select('id');

        if (!error && data) {
          cancelledCount = data.length;
        }
      } catch (err) {
        console.warn(`[ReviewRequestService] Supabase opt-out cancellation error: ${err.message}`);
      }
    } else {
      const records = db.find('review_request_queue', (r) =>
        r.org_id === orgId &&
        r.buyer_phone === cleanPhone &&
        [REVIEW_STATUSES.AWAITING_SETUP, REVIEW_STATUSES.QUEUED, REVIEW_STATUSES.SENDING].includes(r.status)
      );

      for (const rec of records) {
        db.update('review_request_queue', rec.id, {
          status: REVIEW_STATUSES.CANCELLED_OPT_OUT,
          updated_at: new Date().toISOString()
        });
        cancelledCount++;
      }
    }

    if (cancelledCount > 0) {
      console.log(`[ReviewRequestService] Cancelled ${cancelledCount} pending review request(s) for ${maskPhone(cleanPhone)} due to opt-out.`);
    }

    return { cancelled: cancelledCount };
  }

  /**
   * Prepare a review request for a confirmed deal with explicit consent.
   */
  static async prepareRequest({ orgId, leadId, userId, consentConfirmed, dealConfirmed }) {
    if (!orgId || !leadId || !userId) {
      throw new Error('Organization ID, lead ID, and user ID are required.');
    }
    if (consentConfirmed !== true || dealConfirmed !== true) {
      throw new Error('Both completed deal confirmation and customer consent confirmation are required.');
    }

    // 1. Fetch organization settings
    let settings = null;
    const sb = repository.getSupabase();
    if (sb) {
      const { data, error } = await sb.from('review_request_settings').select('review_url,enabled').eq('org_id', orgId).maybeSingle();
      if (error) throw error;
      settings = data;
    } else {
      settings = db.findOne('review_request_settings', (r) => r.org_id === orgId);
    }

    if (!settings?.enabled || !validateReviewUrl(settings.review_url)) {
      const err = new Error('Enable review requests and save a valid HTTPS Google review link first.');
      err.statusCode = 409;
      throw err;
    }

    // 2. Fetch lead and verify confirmed deal status
    let lead = null;
    if (sb) {
      const { data, error } = await sb.from('leads').select('id,buyer_phone,buyer_name,status,org_id').eq('org_id', orgId).eq('id', leadId).maybeSingle();
      if (error) throw error;
      lead = data;
    } else {
      lead = db.findOne('leads', (l) => (l.org_id === orgId || l.organization_id === orgId) && l.id === leadId);
    }

    if (!lead) {
      const err = new Error('Lead not found in this workspace.');
      err.statusCode = 404;
      throw err;
    }

    const cleanPhone = normalizeIndianPhone(lead.buyer_phone || lead.phone);
    if (!cleanPhone || cleanPhone.length !== 12) {
      const err = new Error('A valid 10-digit Indian phone number is required to send a review request.');
      err.statusCode = 400;
      throw err;
    }

    const allowedStatuses = ['converted', 'won', 'completed'];
    if (!allowedStatuses.includes(String(lead.status).toLowerCase())) {
      const err = new Error('Review requests may only be prepared for completed, converted, or won deals.');
      err.statusCode = 409;
      throw err;
    }

    // 3. Verify durable opt-out status
    const isOptedOut = await FollowUpService.isCustomerOptedOut(orgId, cleanPhone);
    if (isOptedOut) {
      const err = new Error('Customer has opted out of notifications. Review request cannot be sent.');
      err.statusCode = 409;
      throw err;
    }

    // 4. Check deduplication: at most 1 review request ever per phone per workspace
    let existing = null;
    if (sb) {
      const { data } = await sb.from('review_request_queue').select('id,status').eq('org_id', orgId).eq('buyer_phone', cleanPhone).maybeSingle();
      existing = data;
    } else {
      existing = db.findOne('review_request_queue', (r) => r.org_id === orgId && r.buyer_phone === cleanPhone);
    }

    if (existing) {
      const err = new Error('A review request was already prepared or delivered for this customer.');
      err.statusCode = 409;
      throw err;
    }

    // 5. Insert queued record
    const row = {
      id: sb ? undefined : 'rev_' + crypto.randomBytes(8).toString('hex'),
      org_id: orgId,
      lead_id: lead.id,
      buyer_phone: cleanPhone,
      status: REVIEW_STATUSES.QUEUED,
      confirmed_by: userId,
      consent_confirmed_at: new Date().toISOString(),
      created_at: new Date().toISOString()
    };

    let createdRecord = null;
    if (sb) {
      const { data, error } = await sb.from('review_request_queue').insert({
        org_id: orgId,
        lead_id: lead.id,
        buyer_phone: cleanPhone,
        status: REVIEW_STATUSES.QUEUED,
        confirmed_by: userId,
        consent_confirmed_at: row.consent_confirmed_at
      }).select().single();

      if (error) throw error;
      createdRecord = data;
    } else {
      createdRecord = db.insert('review_request_queue', row);
    }

    return {
      ok: true,
      request: createdRecord
    };
  }

  /**
   * Execute dispatch of an approved, queued review request.
   * Strictly validates deals, consent, opt-out, WhatsApp rules, and provider socket.
   */
  static async dispatchRequest({ orgId, requestId, activeSock = null, dryRun = false }) {
    if (!orgId || !requestId) throw new Error('orgId and requestId are required.');

    const sb = repository.getSupabase();
    let request = null;

    // 1. Fetch request and check status
    if (sb) {
      const { data, error } = await sb.from('review_request_queue').select('*').eq('org_id', orgId).eq('id', requestId).maybeSingle();
      if (error) throw error;
      request = data;
    } else {
      request = db.findOne('review_request_queue', (r) => r.org_id === orgId && r.id === requestId);
    }

    if (!request) {
      const err = new Error('Review request not found.');
      err.statusCode = 404;
      throw err;
    }

    if (request.status === REVIEW_STATUSES.DELIVERED) {
      return { ok: true, alreadyDelivered: true, status: REVIEW_STATUSES.DELIVERED };
    }

    if (request.status === REVIEW_STATUSES.CANCELLED_OPT_OUT) {
      const err = new Error('Customer previously opted out. Cannot dispatch review request.');
      err.statusCode = 409;
      throw err;
    }

    // 2. Re-verify durable opt-out immediately before dispatch
    const isOptedOut = await FollowUpService.isCustomerOptedOut(orgId, request.buyer_phone);
    if (isOptedOut) {
      await this.cancelOnOptOut(orgId, request.buyer_phone);
      const err = new Error('Customer has opted out of notifications. Review request was cancelled.');
      err.statusCode = 409;
      throw err;
    }

    // 3. Re-verify organization review settings and review URL
    let settings = null;
    if (sb) {
      const { data } = await sb.from('review_request_settings').select('review_url,enabled').eq('org_id', orgId).maybeSingle();
      settings = data;
    } else {
      settings = db.findOne('review_request_settings', (r) => r.org_id === orgId);
    }

    if (!settings?.enabled || !validateReviewUrl(settings.review_url)) {
      const err = new Error('Review requests are currently disabled or have an invalid link.');
      err.statusCode = 409;
      throw err;
    }

    // 4. Fetch organization name & lead details
    let org = null;
    if (sb) {
      const { data } = await sb.from('organizations').select('id,name').eq('id', orgId).maybeSingle();
      org = data;
    } else {
      org = db.findById('organizations', orgId);
    }

    let lead = null;
    if (sb) {
      const { data } = await sb.from('leads').select('buyer_name,status').eq('id', request.lead_id).maybeSingle();
      lead = data;
    } else {
      lead = db.findOne('leads', (l) => l.id === request.lead_id);
    }

    const allowedStatuses = ['converted', 'won', 'completed'];
    if (lead && !allowedStatuses.includes(String(lead.status).toLowerCase())) {
      // Deal was reverted or cancelled
      if (sb) {
        await sb.from('review_request_queue').update({ status: REVIEW_STATUSES.CANCELLED_DEAL_INVALID }).eq('id', requestId);
      } else {
        db.update('review_request_queue', requestId, { status: REVIEW_STATUSES.CANCELLED_DEAL_INVALID });
      }
      const err = new Error('Associated deal is no longer in a confirmed status.');
      err.statusCode = 409;
      throw err;
    }

    // 5. Construct compliant message
    const messageText = this.formatReviewMessage({
      businessName: org?.name || 'our company',
      reviewUrl: settings.review_url,
      customerName: lead?.buyer_name || ''
    });

    // 6. Handle dry-run or mock mode
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        recipient: request.buyer_phone,
        message: messageText
      };
    }

    // 7. Atomic state claim: change status to 'sending'
    if (sb) {
      const { data, error } = await sb
        .from('review_request_queue')
        .update({ status: REVIEW_STATUSES.SENDING, updated_at: new Date().toISOString() })
        .eq('id', requestId)
        .eq('status', request.status)
        .select()
        .single();

      if (error || !data) {
        throw new Error('Concurrent dispatch claim failed.');
      }
    } else {
      db.update('review_request_queue', requestId, { status: REVIEW_STATUSES.SENDING, updated_at: new Date().toISOString() });
    }

    // 8. Dispatch via WhatsApp socket
    try {
      if (!activeSock) {
        throw new Error('WhatsApp connection is not active for this organization.');
      }

      const remoteJid = `${request.buyer_phone}@s.whatsapp.net`;
      await activeSock.sendMessage(remoteJid, { text: messageText });

      // Mark delivered
      const now = new Date().toISOString();
      if (sb) {
        await sb.from('review_request_queue').update({
          status: REVIEW_STATUSES.DELIVERED,
          delivered_at: now,
          updated_at: now
        }).eq('id', requestId);
      } else {
        db.update('review_request_queue', requestId, {
          status: REVIEW_STATUSES.DELIVERED,
          delivered_at: now,
          updated_at: now
        });
      }

      console.log(`[ReviewRequestService] Dispatched review request to ${maskPhone(request.buyer_phone)} for org ${orgId}`);

      return {
        ok: true,
        status: REVIEW_STATUSES.DELIVERED,
        deliveredAt: now
      };
    } catch (dispatchErr) {
      console.error(`[ReviewRequestService] Delivery error for ${maskPhone(request.buyer_phone)}: ${dispatchErr.message}`);

      const failureStatus = dispatchErr.message?.includes('socket')
        ? REVIEW_STATUSES.FAILED
        : REVIEW_STATUSES.UNCERTAIN_DELIVERY;

      if (sb) {
        await sb.from('review_request_queue').update({
          status: failureStatus,
          error_message: dispatchErr.message,
          updated_at: new Date().toISOString()
        }).eq('id', requestId);
      } else {
        db.update('review_request_queue', requestId, {
          status: failureStatus,
          error_message: dispatchErr.message,
          updated_at: new Date().toISOString()
        });
      }

      throw dispatchErr;
    }
  }
}

export default ReviewRequestService;
