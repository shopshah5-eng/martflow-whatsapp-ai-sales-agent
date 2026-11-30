import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
dotenv.config();

import { createClient } from '@supabase/supabase-js';
import db from '../src/db/index.js';
import { invalidateCache } from '../src/services/aiService.js';
import { generateShortSalesReply } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ORG_ID = '6fd354d9-3437-412d-856e-28bc19d44268';
const PDF_SOURCE_PATH = 'C:/Users/Asus/.gemini/antigravity/brain/2f920fc2-4f86-432d-8b7b-0d6ccff43233/.user_uploaded/media_1796032431882_d6b1ae9f.pdf';
const TARGET_FILENAME = 'The_Forge_Amritsar_Membership_Guide_2026.pdf';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
const sb = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false }
});

async function main() {
  console.log('=== Step 1: Read new source PDF and stage locally ===');
  if (!fs.existsSync(PDF_SOURCE_PATH)) {
    throw new Error(`Source PDF not found at ${PDF_SOURCE_PATH}`);
  }
  const pdfBuffer = fs.readFileSync(PDF_SOURCE_PATH);
  console.log(`Read ${pdfBuffer.length} bytes from source PDF`);

  const localCatalogsDir = path.resolve(__dirname, '..', 'catalogs', ORG_ID);
  if (!fs.existsSync(localCatalogsDir)) {
    fs.mkdirSync(localCatalogsDir, { recursive: true });
  }
  const localPdfPath = path.resolve(localCatalogsDir, TARGET_FILENAME);
  fs.writeFileSync(localPdfPath, pdfBuffer);
  console.log(`Saved local PDF to: ${localPdfPath}`);

  // Also maintain alias for backwards compatibility
  const legacyLocalPdfPath = path.resolve(localCatalogsDir, 'Forge_Strength_Club_Membership_Guide_2026.pdf');
  fs.writeFileSync(legacyLocalPdfPath, pdfBuffer);

  console.log('=== Step 2: Upload new PDF to Supabase Storage bucket ===');
  const storagePath = `${ORG_ID}/catalogs/${TARGET_FILENAME}`;
  const { data: uploadData, error: uploadErr } = await sb.storage
    .from('catalogs')
    .upload(storagePath, pdfBuffer, {
      contentType: 'application/pdf',
      upsert: true
    });

  if (uploadErr) {
    console.warn('Supabase storage upload error:', uploadErr.message);
  } else {
    console.log('Supabase storage upload successful:', uploadData);
  }

  // Also upload legacy path for fallback consistency
  await sb.storage
    .from('catalogs')
    .upload(`${ORG_ID}/catalogs/Forge_Strength_Club_Membership_Guide_2026.pdf`, pdfBuffer, {
      contentType: 'application/pdf',
      upsert: true
    });

  const { data: publicUrlData } = sb.storage.from('catalogs').getPublicUrl(storagePath);
  const pdfPublicUrl = publicUrlData?.publicUrl || `https://uriqhusalcdgdlgzgasp.supabase.co/storage/v1/object/public/catalogs/${storagePath}`;
  console.log('Public Brochure URL:', pdfPublicUrl);

  console.log('=== Step 3: Clear previous products for org ===');
  const { error: delErr } = await sb
    .from('products')
    .delete()
    .eq('org_id', ORG_ID);
  if (delErr) console.warn('Supabase delete warning:', delErr.message);

  try {
    const localOld = db.find('products', p => p.org_id === ORG_ID || p.organization_id === ORG_ID);
    for (const p of localOld) {
      db.delete('products', p.id);
    }
  } catch (e) {
    console.warn('Local db clear notice:', e.message);
  }

  console.log('=== Step 4: Define The Forge Amritsar Products from New Guide ===');
  const products = [
    {
      org_id: ORG_ID,
      sku: 'FORGE-MONTHLY-ACCESS',
      name: 'Monthly Access (Flexible)',
      price_raw: '₹2,999 per month',
      category: 'Gym Memberships',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Full flexible access to the Ranjit Avenue gym floor, strength racks and conditioning zones. Unlimited floor access 6:00 AM – 10:00 PM (Mon-Sat), pro strength & free-weight zones, initial fitness assessment on joining, locker & shower facilities.',
      model_specs: 'Unlimited gym floor access 6:00 AM – 10:00 PM (Mon-Sat). Pro strength racks, Olympic lifting platforms, turf sled lanes, heavy dumbbells, conditioning rigs. Initial fitness assessment on joining. Lockers and showers included.',
      specs: {
        access_hours: 'Mon–Sat, 6:00 AM – 10:00 PM (Unlimited floor access)',
        pricing: '₹2,999 per month',
        facilities: 'Olympic lifting platforms, turf sled lanes, heavy dumbbell racks, conditioning rigs, pro strength racks, free-weight zones',
        assessment: 'Initial fitness assessment on joining included',
        amenities: 'Locker & shower facilities included, easy parking at Ranjit Avenue'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-QUARTERLY-TRANSFORM',
      name: 'Quarterly Transform (12-Week Transformation Plan)',
      price_raw: '₹7,499 per 3 months (₹2,500/month effective - Most Popular & Best Value)',
      category: 'Transformation & Coaching',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Most popular membership tier. A structured 12-week transformation plan with coaching check-ins. Works out to ₹2,500/month (cheapest per month of all plans). Includes everything in Monthly Access + custom 12-week workout & nutrition split, bi-weekly coach form & progress reviews, and group conditioning & weekend Hyrox-style training sessions.',
      model_specs: '12-week structured transformation plan. Custom workout split + custom nutrition split. Bi-weekly form & progress reviews with coaches. Group conditioning and weekend sessions (Hyrox training). Plus full unlimited floor access 6 AM - 10 PM.',
      specs: {
        duration: '12 weeks (3 months)',
        pricing: '₹7,499 for 3 months (effective ₹2,500/month - Best Value)',
        workout_plan: 'Custom 12-week workout split written for your body and goals',
        nutrition_plan: 'Custom nutrition split (not crash diets)',
        coaching_reviews: 'Bi-weekly coach form checks and progress reviews',
        group_training: 'Group conditioning & weekend sessions including Hyrox-style training',
        floor_access: 'Unlimited gym floor access (6:00 AM – 10:00 PM Mon-Sat) plus lockers and showers'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-ELITE-1ON1',
      name: 'Elite 1-on-1 Coaching (Dedicated Personal Coach)',
      price_raw: '₹14,999 per month',
      category: 'Personal Coaching',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Elite personal coaching. A dedicated personal coach beside you on the gym floor during your workout for maximum accountability, form corrections and progressive overload. Includes everything in Quarterly Transform + 1-on-1 coached floor sessions, tailored macro & recovery guidance, and priority WhatsApp coach support.',
      model_specs: 'Dedicated coach beside you on the floor. 1-on-1 coached floor sessions. Form checks and progressive overload tracked week to week. Tailored macro and recovery guidance. Priority WhatsApp coach support. Everything in Quarterly Transform included.',
      specs: {
        pricing: '₹14,999 per month',
        coaching: 'Dedicated personal coach beside you on the floor (not an appointment booked days later)',
        coached_sessions: '1-on-1 coached floor sessions with continuous form checks',
        programming: 'Tailored training, macro nutrition, and recovery guidance',
        support: 'Priority WhatsApp coach support for daily accountability',
        all_inclusions: 'Includes all floor access, equipment, conditioning, lockers, and showers'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-TOUR-VISIT',
      name: 'Gym Tour & Floor Visit (Zero Obligation)',
      price_raw: 'Free / Zero Obligation',
      category: 'Tours & Visits',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Visit THE FORGE at Ranjit Avenue, Amritsar with zero obligation before joining. Tour our strength racks, Olympic platforms, turf lanes, meet the coaches, and see the training floor.',
      model_specs: 'Free zero-obligation tour and floor walk-through at Ranjit Avenue. See our pro racks, Olympic platforms, turf sled lanes, and meet the floor coaching team.',
      specs: {
        cost: 'Free / Zero Obligation',
        location: 'Ranjit Avenue, Amritsar, Punjab 143001',
        how_to_book: 'Message on WhatsApp to schedule your visit time'
      },
      is_active: true
    }
  ];

  console.log('Inserting products into Supabase...');
  const { data: insertedProds, error: insertErr } = await sb
    .from('products')
    .insert(products)
    .select();

  if (insertErr) {
    console.error('Supabase product insert error:', insertErr);
    throw insertErr;
  }
  console.log(`Inserted ${insertedProds.length} products successfully into Supabase!`);

  // Mirror into local db
  for (const p of products) {
    db.insert('products', { ...p, organization_id: ORG_ID });
  }

  console.log('=== Step 5: Update Organization details and 9-Page Knowledge Base ===');
  const forgeKnowledge = `
THE FORGE AMRITSAR - OFFICIAL MEMBERSHIP & PRICE GUIDE (2026)
Compiled directly from the-forge-amritsar.vercel.app

OVERVIEW & COMMUNITY:
- Name: The Forge Amritsar (The Forge)
- Concept: Community-first strength and conditioning gym with 600+ members in Amritsar and hands-on floor coaching rather than unsupervised access. A training ground for physical and mental growth, not a fitness trend.
- Built around: Coach on the floor beside you, pro-grade racks and platforms, a tight-knit local community.

LOCATION & ACCESS:
- Address: Ranjit Avenue, Amritsar, Punjab 143001.
- Easy parking at the Ranjit Avenue location.
- Opening Hours: Monday to Saturday, 6:00 AM – 10:00 PM (Unlimited floor access 6 AM – 10 PM). Sunday hours to be confirmed.
- Contact WhatsApp: +91 91157 48457 (wa.me/919115748457).
- Website: https://the-forge-amritsar.vercel.app

MEMBERSHIP PLANS (EXACT PUBLISHED RATES):
1. Flexible Monthly Access: ₹2,999/month
   - Full access to the Ranjit Avenue gym floor, strength racks and conditioning zones.
   - Unlimited gym floor access (6:00 AM – 10:00 PM, Mon-Sat).
   - Pro strength & free-weight zones, Olympic platforms, turf sled lanes.
   - Initial fitness assessment on joining.
   - Locker & shower facilities included.

2. Most Popular - Quarterly Transform (12-Week Transformation Plan): ₹7,499 per 3 months (Works out to ₹2,500/month - Cheapest per month / Best value)
   - Everything in Monthly Access.
   - Custom 12-week workout & nutrition split (tailored for fat loss or muscle gain, not crash diets).
   - Bi-weekly coach form & progress reviews.
   - Group conditioning & weekend sessions, including Hyrox-style training.

3. Elite 1-on-1 Coaching: ₹14,999/month
   - Everything in Quarterly Transform.
   - A dedicated personal coach beside you on the gym floor during your workout for maximum accountability.
   - 1-on-1 coached floor sessions with form checks and progressive overload.
   - Tailored macro & recovery guidance.
   - Priority WhatsApp coach support.

WHICH PLAN FITS:
- If you want access and train yourself: Monthly Access (₹2,999/mo).
- If you want a plan written for you with reviews: Quarterly Transform (₹7,499 / 3 months = ₹2,500/mo).
- If you want a coach beside you on the floor: 1-on-1 Coaching (₹14,999/mo).
- If you are not sure yet: Ask for a gym tour first — visit the Ranjit Avenue floor with zero obligation!

FLOOR FACILITIES & EQUIPMENT:
- Olympic lifting platforms
- Turf sled lanes for conditioning circuits
- Heavy dumbbell racks in dedicated free-weight area
- Conditioning rigs separate from the strength area
- Pro strength racks and squat racks
- Dedicated 1-on-1 coaching zones
- Locker & shower facilities
- Easy parking

FOUR FOCUS AREAS:
1. Strength & Conditioning: Olympic lifting platforms, turf sled lanes, heavy dumbbells and rigs built for progression. Included in all plans.
2. 1-on-1 Floor Coaching: Dedicated coach working beside you with custom training & nutrition.
3. Fat Loss & Transformation: Structured 12-week coaching check-ins and bi-weekly reviews rather than crash diets.
4. Group & Hyrox Training: Group conditioning and Hyrox-style weekend sessions.

MEMBERSHIP TERMS & TOUR POLICY:
- Zero obligation tour/visit: Anyone can message on WhatsApp (+91 91157 48457) to visit the Ranjit Avenue floor before joining.
- Three steps to join: 1. Message on WhatsApp -> 2. Book a visit -> 3. Pick a plan & start (with initial fitness assessment).
- Terms to confirm directly with desk: Joining fee, GST status, refund/freeze rules.

OFFICIAL BROCHURE / PDF:
- File: The_Forge_Amritsar_Membership_Guide_2026.pdf
- Automatically shared when customers ask for brochure, catalog, rate list, fees or price guide.
`.trim();

  const welcomeMsg = "Hey! Welcome to The Forge Amritsar 😊 We're located in Ranjit Avenue (Mon-Sat, 6 AM - 10 PM). Are you looking for flexible monthly access, our 12-week transformation plan, or 1-on-1 floor coaching?";

  const orgUpdates = {
    name: 'The Forge Amritsar',
    company_city: 'Amritsar',
    city_base: 'Ranjit Avenue, Amritsar, Punjab 143001',
    website_url: 'https://the-forge-amritsar.vercel.app',
    business_type: 'gym',
    catalog_pdf_name: TARGET_FILENAME,
    website_knowledge: forgeKnowledge,
    wa_welcome_message: welcomeMsg,
    welcome_message: welcomeMsg
  };

  const { data: updatedOrg, error: orgErr } = await sb
    .from('organizations')
    .update(orgUpdates)
    .eq('id', ORG_ID)
    .select();

  if (orgErr) {
    console.error('Supabase organization update error:', orgErr);
    throw orgErr;
  }
  console.log('Supabase organization updated successfully:', updatedOrg);

  // Update local db store
  try {
    db.update('organizations', ORG_ID, orgUpdates);
  } catch (e) {
    console.warn('Local org update notice:', e.message);
  }

  // Update config.json if present
  try {
    const configPath = path.resolve(__dirname, '..', 'config.json');
    if (fs.existsSync(configPath)) {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      cfg.companyName = 'The Forge Amritsar';
      cfg.businessType = 'gym';
      cfg.companyCity = 'Amritsar';
      cfg.websiteUrl = 'https://the-forge-amritsar.vercel.app';
      cfg.welcomeMessage = welcomeMsg;
      cfg.catalogPdfName = TARGET_FILENAME;
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
      console.log('Updated config.json');
    }
  } catch (e) {
    console.warn('config.json update notice:', e.message);
  }

  // Invalidate in-memory caches
  invalidateCache(ORG_ID);
  invalidateCache(null);
  console.log('Cleared AI cache for org:', ORG_ID);

  console.log('\n=== Step 6: Test AI queries against new The Forge Amritsar catalog ===');
  const testQueries = [
    'Hey what are your membership prices?',
    'Where is the gym located and what are your timings?',
    'Can you send me your membership guide or catalog pdf?',
    'Can I come and see the gym first before joining?'
  ];

  for (const q of testQueries) {
    console.log(`\nTesting Query: "${q}"`);
    const reply = await generateShortSalesReply({
      organizationId: ORG_ID,
      org: { ...orgUpdates, id: ORG_ID },
      lead: { name: 'Amanpreet Singh', phone: '919876500000' },
      incomingText: q,
      conversationHistory: []
    });
    console.log(`AI Reply: "${reply?.reply}"`);
    if (reply?.matchedBrochureUrl) {
      console.log(`Attached Brochure: ${reply.matchedBrochureName} -> ${reply.matchedBrochureUrl}`);
    }
  }

  console.log('\n=== SUCCESS: The Forge Amritsar guide 100% updated for shopshah5@gmail.com! ===');
  process.exit(0);
}

main().catch(err => {
  console.error('Fatal error during upload:', err);
  process.exit(1);
});
