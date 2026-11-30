import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
dotenv.config();

import { createClient } from '@supabase/supabase-js';
import db from '../src/db/index.js';
import { invalidateCache } from '../src/services/aiService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ORG_ID = '6fd354d9-3437-412d-856e-28bc19d44268';
const PDF_SOURCE_PATH = 'C:/Users/Asus/.gemini/antigravity/brain/2f920fc2-4f86-432d-8b7b-0d6ccff43233/.user_uploaded/media_1796028673049_e70dbc4b.pdf';
const TARGET_FILENAME = 'Forge_Strength_Club_Membership_Guide_2026.pdf';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
const sb = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false }
});

async function main() {
  console.log('--- Step 1: Read source PDF and stage locally ---');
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

  console.log('--- Step 2: Upload PDF to Supabase Storage bucket ---');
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

  const { data: publicUrlData } = sb.storage.from('catalogs').getPublicUrl(storagePath);
  const pdfPublicUrl = publicUrlData?.publicUrl || `https://uriqhusalcdgdlgzgasp.supabase.co/storage/v1/object/public/catalogs/${storagePath}`;
  console.log('Public Brochure URL:', pdfPublicUrl);

  console.log('--- Step 3: Deactivate / Remove old products for org ---');
  const { data: deletedProds, error: delErr } = await sb
    .from('products')
    .delete()
    .eq('org_id', ORG_ID);
  console.log('Deleted old products in Supabase:', deletedProds, delErr);

  // Clear products in local db map if present
  try {
    const localOld = db.find('products', p => p.org_id === ORG_ID || p.organization_id === ORG_ID);
    for (const p of localOld) {
      db.delete('products', p.id);
    }
  } catch (e) {
    console.warn('Local db clear notice:', e.message);
  }

  console.log('--- Step 4: Define Forge Strength Club Products ---');
  const products = [
    {
      org_id: ORG_ID,
      sku: 'FORGE-DAY-PASS',
      name: 'Day Pass (Forge Strength Club)',
      price_raw: '₹499 per visit (₹350 if accompanied by member)',
      category: 'Gym Memberships',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'One full-day floor access for travellers and guests. Buy at the desk, no ID needed. Includes locker and towel. No joining fee, no commitment.',
      model_specs: 'One full-day access to full strength floor, machines, cardio corner, changing rooms, lockers, showers and towel service. (Functional zone excluded). Guest rate with active member: ₹350.',
      specs: {
        access: '1 full day floor access',
        timing: 'Full day during opening hours',
        inclusions: 'Locker + towel included',
        joining_fee: '₹0 (None)',
        commitment: 'None, pay per visit'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-OFF-PEAK',
      name: 'Off-Peak Monthly Membership',
      price_raw: '₹1,499 per month',
      category: 'Gym Memberships',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Best value membership if you can train outside peak hours (07:00–09:30 and 18:00–21:00). Access Mon–Sat 10:00–17:00. Cheapest way to be a member.',
      model_specs: 'Access Mon–Sat 10:00–17:00. Full strength floor, machines, cardio corner, changing room, lockers, showers, towel service. Freeze: 1 week/year. Joining fee ₹999 waived under launch offer.',
      specs: {
        hours: 'Mon–Sat 10:00–17:00 (Outside peak hours)',
        zones: 'Full strength floor, machines, cardio, lockers, showers',
        freeze: '1 week per year',
        joining_fee: '₹999 (Currently waived during launch offer)'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-FLEX-12',
      name: 'Flex 12 Rolling Monthly Membership',
      price_raw: '₹2,999 per month',
      category: 'Gym Memberships',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Rolling monthly membership, cancel anytime with 15 days notice. Any-hour access 7 days a week across all zones.',
      model_specs: 'Any-hour access 7 days a week, all zones (strength floor, functional turf strip, machines, cardio). 1 guest pass per month. Freeze: 1 month/year. Towel service: bring own or ₹200/mo. Student discount: 15% off with valid student ID.',
      specs: {
        hours: 'Any-hour access, 7 days a week',
        zones: 'All zones (Strength, Functional, Machines, Cardio)',
        cancellation: 'Cancel anytime with 15 days notice (WhatsApp or email)',
        guest_passes: '1 guest pass per month',
        freeze: '1 month per year',
        student_discount: '15% off with valid student ID'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-PREMIUM-6',
      name: 'Premium 6 (6-Month Membership)',
      price_raw: '₹14,999 for 6 months (₹2,500/month)',
      category: 'Gym Memberships',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Works out to ₹2,500/month. The most common choice for regular lifters training 4+ times a week. Any-hour access 7 days across all zones.',
      model_specs: 'Any-hour access 7 days, all zones. 2 guest passes per month. Freeze: 2 months per term. 1 free InBody body composition scan included. Towel service included. Student discount: 15% off with valid student ID.',
      specs: {
        term: '6 months',
        effective_rate: '₹2,500/month',
        guest_passes: '2 guest passes per month',
        freeze: '2 months per term',
        free_scans: '1 free body composition scan',
        towel_service: 'Included'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-ELITE-12',
      name: 'Elite 12 (12-Month Annual Membership)',
      price_raw: '₹24,999 for 12 months (₹2,083/month)',
      category: 'Gym Memberships',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Works out to ₹2,083/month — cheapest per month rate we offer. Any-hour access 7 days across all zones with maximum perks. Annual upgrade offer: Pay in full and get 2 extra months free (14 months total)!',
      model_specs: 'Any-hour access 7 days, all zones. 4 guest passes per month. Freeze: 3 months per term. 4 free body composition scans. 1 free physio screening included. Towel service included. Annual offer: 2 extra months free on full payment.',
      specs: {
        term: '12 months (+ 2 extra months free on full payment)',
        effective_rate: '₹2,083/month',
        guest_passes: '4 guest passes per month',
        freeze: '3 months per term',
        free_scans: '4 free body composition scans',
        physio_screening: '1 free physiotherapy screening',
        towel_service: 'Included'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-COACHED',
      name: 'Coached Membership (Gym + Personal Training)',
      price_raw: '₹8,999 per month',
      category: 'Personal Training & Coaching',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'For members on a structured programme with a dedicated strength coach. Includes full gym access (Everything in Flex 12) plus 8 one-on-one PT sessions each month.',
      model_specs: 'Everything in Flex 12 (any-hour access 7 days, all zones) + 8 × 1:1 Personal Training sessions/month, written custom workout programme, nutrition outline, monthly progress review, towel service included, 1 free scan, freeze 1 month/year.',
      specs: {
        inclusions: 'Full 7-day gym access + 8 × 1:1 PT sessions/month',
        coaching: 'Custom written programme + nutrition outline',
        reviews: 'Monthly progress review with strength coach',
        cancellation: 'Rolling monthly with 15 days notice'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-FREE-TRIAL',
      name: 'Free Trial Week (7 Days)',
      price_raw: '₹0 (100% Free for 7 consecutive days)',
      category: 'Free Trial',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: '7 days completely free. No card, no joining fee, no auto-enrolment. Use the whole gym, every zone, any hour. At the end you either join or walk away — we will not call you more than once.',
      model_specs: '7 consecutive days from first visit. Full access to every zone and every hour. Includes 1 free orientation session with a coach, locker & shower access, and 1 free body composition scan. Requires photo ID at the front desk.',
      specs: {
        duration: '7 consecutive days',
        price: '₹0 Free',
        requirements: 'Photo ID at front desk + 1-page trial waiver',
        inclusions: 'Full gym access, coach orientation, 1 body composition scan, locker & shower',
        commitment: 'Zero commitment, no card required'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-PT-SESSION',
      name: '1:1 Personal Training (Per Session / Pack of 10)',
      price_raw: '₹800 per session (₹700 each in pack of 10 for ₹7,000)',
      category: 'Add-ons & Training',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Individual 1:1 coaching session with a certified strength and conditioning coach. Single session ₹800, or pack of 10 sessions for ₹7,000 (₹700/session).',
      model_specs: 'Tailored lifting technique coaching (squat, bench, deadlift), powerlifting, bodybuilding, or rehab. Booked by appointment.',
      specs: {
        single_session: '₹800',
        pack_of_10: '₹7,000 (₹700 per session)'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-ICE-BATH',
      name: 'Ice Bath & Recovery Room Session (30 Min)',
      price_raw: '₹200 per 30-minute session',
      category: 'Recovery & Wellness',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Cold water immersion / ice bath recovery session (30 minutes). Booked at the desk, subject to availability. Foam rollers and massage guns also available in recovery area.',
      model_specs: 'Temperature-controlled cold immersion bath for post-heavy training recovery, reducing muscle soreness and inflammation. 30-minute slot.',
      specs: {
        duration: '30 minutes',
        price: '₹200 per session',
        booking: 'At front desk'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-PHYSIO',
      name: 'Physiotherapy Session (Visiting Physio)',
      price_raw: '₹900 per session',
      category: 'Recovery & Wellness',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Assessment and treatment with our visiting sports physiotherapist. Available Tuesday and Thursday evenings at the gym studio.',
      model_specs: 'Injury assessment, rehabilitation, dry needling, joint mobility, and lifting biomechanics. Available Tue & Thu 17:00–21:00.',
      specs: {
        schedule: 'Tuesday & Thursday evenings',
        price: '₹900 per consultation/treatment session'
      },
      is_active: true
    },
    {
      org_id: ORG_ID,
      sku: 'FORGE-ADDONS-COMBO',
      name: 'Gym Facilities & Day Add-ons (Lockers, Towels, Scans)',
      price_raw: 'Body Scan ₹300 | Small Locker ₹300/mo | Large Locker ₹500/mo | Towel ₹200/mo',
      category: 'Add-ons & Extras',
      brochure_filename: TARGET_FILENAME,
      brochure_url: pdfPublicUrl,
      description: 'Optional amenities: Body composition scan (₹300 InBody report), Monthly small locker (₹300), Monthly large locker (₹500, fits cabin bag), Monthly towel service (₹200 fresh towel each visit).',
      model_specs: 'Lockers feature key-card access with padlocks provided. Body scans take 10 minutes with full segmental lean mass and body fat printout.',
      specs: {
        body_scan: '₹300 per scan',
        small_locker: '₹300 per month',
        large_locker: '₹500 per month',
        towel_service: '₹200 per month'
      },
      is_active: true
    }
  ];

  console.log(`Inserting ${products.length} Forge Strength Club products into Supabase...`);
  const { data: inserted, error: insertErr } = await sb.from('products').insert(products).select();
  if (insertErr) {
    throw new Error(`Failed to insert products: ${insertErr.message}`);
  }
  console.log(`Successfully inserted ${inserted?.length || products.length} products into Supabase.`);

  // Also sync to local db store
  for (const p of products) {
    db.insert('products', { ...p, organization_id: ORG_ID });
  }

  console.log('--- Step 5: Build Comprehensive Website Knowledge Base ---');
  const websiteKnowledge = `FORGE STRENGTH CLUB | OFFICIAL COMPENDIUM & MEMBERSHIP GUIDE 2026
Tagline: "Train heavy. Recover properly."
Established: 2019 | Active Members: 640 | Floor Area: 6,200 sq ft strength-first gym.

1. LOCATION & CONTACT
- Address: 2nd Floor, Plot 14, Sector 34-A, Ludhiana, Punjab 141001 (Above Bharat Sweets, lift access to 2nd floor).
- Landmark: Opposite Sector 34 bus stop. 10 minutes from Ludhiana Junction railway station. Auto and cab drop right at the main gate.
- Parking: Free 40-car parking at the rear (one vehicle per membership).
- Phone / WhatsApp: +91 98765 43210 (or message directly on this WhatsApp).
- Email: hello@forgegym.example | Manager: Ritika Sharma (ritika@forgegym.example).
- Accessibility: Lift directly to the gym floor, wide doorways, accessible changing room and shower.

2. OPERATING HOURS & PEAK CAPPING
- Monday to Friday: 05:00 – 23:00 (5:00 AM to 11:00 PM)
- Saturday: 06:00 – 21:00 (6:00 AM to 9:00 PM)
- Sunday: 07:00 – 14:00 (7:00 AM to 2:00 PM)
- Peak Hours: 07:00 – 09:30 morning & 18:00 – 21:00 evening.
- Strict Floor Cap: Floor is capped at 55 members at any time during peak hours so lifters never queue for a squat rack or bench.
- Staffed Desk Hours: Mon–Fri 06:00–22:00, Sat 07:00–20:00, Sun 08:00–13:00.

3. FACILITIES & EQUIPMENT (WHAT IS ON THE FLOOR)
- Strength Floor: 8 power racks, 4 competition flat/incline benches, 2 deadlift platforms with calibrated steel plates, dumbbells up to 60 kg in 2 kg increments. Chalk bowls provided by platforms.
- Machines: Plate-loaded and selectorised machines for chest, back, shoulders, arms, legs and calves. 2 cable crossover stations.
- Cardio Corner: 6 treadmills, 4 cross-trainers, 2 rowers, 2 air bikes (each with individual screen).
- Functional Zone: Turf strip, kettlebells 4–48 kg, battle ropes, sled track, plyo boxes, gymnastic rings.
- Studio: Separate air-conditioned room used exclusively for 1:1 coaching, mobility and stretching (NOT used for group classes).
- Changing Rooms & Showers: Dedicated Men's and Women's change rooms, 24 lockers each, 4 hot showers per side. Hot water timings: 06:00–11:00 morning and 17:00–22:00 evening.
- Recovery Area: Foam rollers, massage guns, stretch mats, and cold immersion ice bath (₹200/session add-on).
- Amenities: Free chilled filtered water refill stations, free high-speed Wi-Fi, 40-car free parking, 24x7 CCTV in all public areas.
- WHAT WE DO NOT HAVE: No group aerobics, no Zumba/dance classes, no boxing ring, no wet sauna/steam, no childcare, no swimming pool. We are built strictly for strength, powerlifting, bodybuilding, and functional training.

4. MEMBERSHIP PLANS & PRICING
(All prices are per person, inclusive of GST)
- DAY PASS: ₹499 per visit. For guests & travellers. Buy at desk, no ID needed. Includes full strength floor, locker & towel. No joining fee, no commitment. (Accompanied by member: ₹350).
- OFF-PEAK: ₹1,499 per month. Best value if training outside peak hours. Access Mon–Sat 10:00–17:00. Full strength floor, lockers, showers. Freeze: 1 week/yr.
- FLEX 12: ₹2,999 per month. Rolling monthly membership, cancel anytime with 15 days notice. Any-hour access 7 days, all zones, 1 guest pass/mo, freeze 1 month/yr.
- PREMIUM 6: ₹14,999 for 6 months (works out to ₹2,500/mo). Most common choice. Any-hour access 7 days, all zones, 2 guest passes/mo, freeze 2 months/term, 1 free body composition scan, towel service included.
- ELITE 12: ₹24,999 for 12 months (works out to ₹2,083/mo — cheapest per month). Any-hour access 7 days, all zones, 4 guest passes/mo, freeze 3 months/term, 4 free body composition scans, 1 free physio screening, towel service included.
- COACHED: ₹8,999 per month. Gym access (all Flex 12 benefits) + 8 × 1:1 Personal Training sessions/month with strength coach, written workout programme, nutrition outline, monthly progress review. Freeze 1 month/yr.

5. FREE TRIAL WEEK (7 DAYS FREE)
- 7 consecutive days free from first visit. No card, no joining fee, no auto-enrolment.
- Use the whole gym, every zone, any hour.
- Included: 1 free orientation session with a coach, locker & shower access, 1 free InBody body composition scan.
- Walk in or message on WhatsApp -> show photo ID at desk -> sign 1-page trial waiver -> start first workout.
- Also free before you commit: 15-minute facility tour anytime, or 20-minute coach goal consultation (free, zero obligation). Single free day pass available if not wanting a full week.

6. CURRENT OFFERS & DISCOUNTS
- Launch Offer: Joining fee (₹999) is WAIVED on every plan until 31 March 2026.
- Bring a Friend Offer: Two people joining together get 10% off each on any plan of 6 months or longer (Premium 6 or Elite 12).
- Student Offer: 15% off Flex 12 and Premium 6 with a valid student ID.
- Annual Upgrade Offer: Pay for Elite 12 in full and receive 2 extra months completely free (14 months total).

7. ADD-ONS, DAY RATES & ONE-OFF FEES
- 1:1 Personal Training: ₹800 per session (or ₹700 each in a pack of 10 for ₹7,000).
- Small-Group PT (2-3 people): ₹450 per person per session (booked in blocks of 4).
- Body Composition Scan: ₹300 (InBody report, 10 min).
- Ice Bath / Recovery Room: ₹200 for 30 minutes (booked at desk).
- Physiotherapy Session: ₹900 (visiting sports physio, Tue & Thu evenings).
- Locker Rental: Monthly small locker ₹300 (padlock included, key card access) | Monthly large locker ₹500 (fits cabin bag).
- Towel Service: ₹200 per month (fresh clean towel each visit).
- Guest Day Pass: ₹499 (or ₹350 if accompanied by active member).
- Replacement Membership Card: ₹150 (first replacement free).

8. BILLING, FREEZING, CANCELLATION & TRANSFERS
- Payment Options: UPI autopay, debit/credit card mandate, or cash at desk. Fixed plans payable in 1 go or up to 3 instalments. GST invoices available.
- Freezing: Minimum 7 days in blocks of 7 days. Request at least 3 days before freeze starts (late request fee ₹200). Fixed plans extend end date by freeze period.
- Rolling Cancellation (Flex 12, Coached): 15 days written notice (WhatsApp or email). Zero cancellation fee.
- Fixed-Term Cancellation (Premium 6, Elite 12): Early cancellation fee is ₹1,500, and free months used are charged at monthly rate. Alternatively, transfer the remaining term to another person for just ₹500 (original and new member both present at desk).
- Medical Freeze & Refunds: Free freeze up to 3 months with doctor note. Pro-rata refund of unused full months on medical grounds. Day passes non-refundable.

9. HOUSE RULES
01. Rack your weights. Chalk goes in bins, not on the floor.
02. Squat racks are for 25 minutes during peak hours (07:00–09:30 & 18:00–21:00); let others work in.
03. Chalk is allowed. Baby powder is strictly banned.
04. Drop deadlifts only on platforms with bumper plates. Controlled lower on dumbbells and machines.
05. Wipe down what you sweat on (sanitiser and blue roll stations provided).
06. No phone calls on the floor (take calls to lobby). Filming own sets is fine; filming other members is not.
07. Headphones on, music down.
08. One guest at a time, and guest must sign in at front desk.
09. Sportswear and closed shoes mandatory (no barefoot outside turf, no jeans, no sandals/crocs).
10. Report equipment damage immediately.`;

  console.log('--- Step 6: Update Organization Details in Supabase ---');
  const orgUpdates = {
    name: 'Forge Strength Club',
    business_type: 'Gym & Strength Training Facility',
    company_city: 'Sector 34-A, Ludhiana, Punjab',
    city_base: 'Sector 34-A, Ludhiana, Punjab',
    catalog_pdf_name: TARGET_FILENAME,
    website_knowledge: websiteKnowledge,
    wa_welcome_message: `Welcome to Forge Strength Club! 🏋️‍♂️
Train heavy. Recover properly.

We are a 6,200 sq ft strength-first gym in Sector 34-A, Ludhiana.

• 7-Day Free Trial available (no card needed)
• Plans from ₹1,499/mo (Off-Peak) to ₹2,999/mo (Flex) and ₹8,999/mo (Coached with 8 PT sessions)
• Day Pass: ₹499/visit (₹350 with a member)
• Timings: Mon–Fri 05:00–23:00 | Sat 06:00–21:00 | Sun 07:00–14:00
• 40-car free parking, lift access, hot showers & lockers

How can we help you reach your fitness goals today?`,
    updated_at: new Date().toISOString()
  };

  const { data: updatedOrg, error: orgErr } = await sb
    .from('organizations')
    .update(orgUpdates)
    .eq('id', ORG_ID)
    .select();

  if (orgErr) {
    throw new Error(`Failed to update organization: ${orgErr.message}`);
  }
  console.log('Successfully updated organization in Supabase:', updatedOrg);

  // Also update local db
  try {
    db.update('organizations', ORG_ID, orgUpdates);
  } catch (e) {
    console.warn('Local db org update notice:', e.message);
  }

  console.log('--- Step 7: Invalidate AI Caches ---');
  invalidateCache(ORG_ID);
  console.log(`Cache invalidated for org ${ORG_ID}`);

  console.log('--- Step 8: Verify AI Response Simulation ---');
  const { generateShortSalesReply } = await import('../server.js');
  const testQueries = [
    'Hi, what are your gym membership plans and prices?',
    'Where is the gym located and what are the opening hours?',
    'Can you send me your catalog / price list PDF?',
    'Do you have a free trial?'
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

  console.log('\n=== COMPLETE: Forge Strength Club uploaded & active for shopshah5@gmail.com! ===');
}

main().catch(err => {
  console.error('Fatal error during upload:', err);
  process.exit(1);
});
