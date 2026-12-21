const ALLOWED_CATEGORIES = new Set([
  "construction",
  "electrical",
  "water",
  "govt_scheme",
  "government",
  "other",
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true, service: "bharat-sewa-sathi" });
    }

    if (url.pathname === "/api/bookings" && request.method === "POST") {
      return handleCreateBooking(request, env);
    }

    if (url.pathname === "/api/admin/orders/verify-paid" && request.method === "POST") {
      return handleVerifyPaid(request, env);
    }

    // ===== संपर्क यादी आणि सर्वांना संदेश =====
    if (url.pathname === "/api/admin/contacts") {
      return handleContacts(request, env, url);
    }

    if (url.pathname === "/api/admin/broadcast" && request.method === "POST") {
      return handleBroadcast(request, env);
    }

    if (url.pathname === "/api/admin/orders" && request.method === "GET") {
      return handleOrdersList(request, env);
    }

    if (url.pathname === "/api/admin/orders/notify" && request.method === "POST") {
      return handleOrderNotify(request, env);
    }

    return json({ error: "Not Found" }, 404);
  },
};

function travelFromNotes(notes) {
  const m = String(notes || "").match(/प्रवास:\s*₹\s*(\d+)/);
  return m ? Number(m[1]) : 0;
}

function calcSplit(amount, travel) {
  const total = Math.round((Number(amount) || 0) * 100) / 100;
  const travelAmount = Math.min(Math.max(Number(travel) || 0, 0), total);
  const workAmount = total - travelAmount;
  const commissionRate = 0.2;
  const commissionAmount = Math.round(workAmount * commissionRate * 100) / 100;
  const providerPayout = Math.round((workAmount - commissionAmount + travelAmount) * 100) / 100;
  return { total, travelAmount, commissionRate, commissionAmount, providerPayout };
}

function payoutTextWithTravel(payout, travel) {
  const t = Number(travel) || 0;
  const base = Number(payout) - t;
  if (t > 0 && base > 0) return `₹${base} + प्रवास ₹${t} = ₹${payout}`;
  return formatPayoutText(payout);
}

function normalizeWaPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  return digits;
}

// पूर्ण पत्त्याऐवजी फक्त सुरुवातीचा परिसर दाखवण्यासाठी (उदा. "वाघोली पुणे")
function formatAreaOnly(raw) {
  const s = String(raw || "").trim();
  if (!s) return "-";
  return s.split(",")[0].trim() || s;
}

function formatPayoutText(payout) {
  const n = Number(payout);
  if (!Number.isFinite(n) || n <= 0) return "ठरल्याप्रमाणे (चर्चेनंतर)";
  return `₹${n}`;
}

// notes मधून फक्त कामाचा तपशील काढण्यासाठी.
// पूर्ण पत्ता आणि पिनकोड कामगाराला जाणार नाही.
function workDetail(notes) {
  const parts = String(notes || "").split("|").map((s) => s.trim());
  const start = parts.findIndex((p) =>
    ["मिस्त्री", "बिगारी", "महिला बिगारी", "इलेक्ट्रिकल", "प्लंबिंग", "इतर काम"].includes(p)
  );
  return start >= 0 ? parts.slice(start).join(" | ") : "";
}

async function handleCreateBooking(request, env) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ error: "अवैध JSON डेटा." }, 400);
    }

    const category = String(body.service_category || "").trim();
    const rawServiceId = String(body.service_id || "").trim();
    const serviceId = UUID_REGEX.test(rawServiceId) ? rawServiceId : null;

    const customerName = String(body.customer_name || "").trim();
    const phone = String(body.phone || "").replace(/\D/g, "");
    const rawPincode = String(body.pincode || "").replace(/\D/g, "");
    const pincode = /^\d{6}$/.test(rawPincode) ? rawPincode : null;
    const location = String(body.location || "").trim();
    const notes = String(body.notes || "").trim();
    const estimatedAmount =
      body.estimated_amount === "" || body.estimated_amount == null
        ? 0
        : Number(body.estimated_amount);

    if (!ALLOWED_CATEGORIES.has(category)) {
      return json({ error: "अवैध सेवा प्रकार." }, 400);
    }
    if (
      !customerName ||
      phone.length !== 10 ||
      !location ||
      !Number.isFinite(estimatedAmount) ||
      estimatedAmount < 0
    ) {
      return json({ error: "कृपया सर्व आवश्यक माहिती योग्य भरा." }, 400);
    }

    const supabaseUrl = sbBase(env);
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return json({ error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
    }

    const split = calcSplit(estimatedAmount, travelFromNotes(notes));
    const combinedNotes = [
      `ठिकाण: ${location}`,
      pincode ? `पिनकोड: ${pincode}` : null,
      notes || null,
    ]
      .filter(Boolean)
      .join(" | ");

    const bookingsTable = env.BOOKINGS_TABLE || "bookings";
    const insertPayload = {
      customer_name: customerName,
      customer_phone: phone,
      phone,
      location,
      site_address: location,
      pincode,
      service_category: category,
      service_type: category,
      service_id: serviceId,
      notes: combinedNotes,
      estimated_amount: split.total,
      total_amount: split.total,
      commission_rate: split.commissionRate,
      commission_amount: split.commissionAmount,
      provider_payout: split.providerPayout,
      status: "pending",
      payment_status: "pending",
    };

    const dbRes = await fetch(`${supabaseUrl}/rest/v1/${bookingsTable}`, {
      method: "POST",
      headers: sbHeaders(env, { Prefer: "return=representation" }),
      body: JSON.stringify(insertPayload),
    });

    if (!dbRes.ok) {
      const details = await dbRes.text();
      return json(
        { error: "Supabase मध्ये बुकिंग सेव्ह झाले नाही.", status: dbRes.status, details },
        500
      );
    }

    const rows = await dbRes.json();
    const created = Array.isArray(rows) ? rows[0] : rows;

    // ऑर्डर तयार झाल्यावर लगेच "पैसे जमा" दावा न करता फक्त उपलब्ध कामाचा अलर्ट
    const providerNotify = await notifyProviders(env, created).catch(() => null);

    let emailSent = false;
    if (env.RESEND_API_KEY && env.ADMIN_EMAIL) {
      const emailRes = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: env.FROM_EMAIL || "alerts@bharatsewasathi.in",
          to: [env.ADMIN_EMAIL],
          subject: `नवीन बुकिंग (${category}) - #${created.id}`,
          text: [
            `ऑर्डर ID: #${created.id}`,
            `सेवा: ${category}`,
            `Service ID: ${serviceId || "-"}`,
            `नाव: ${customerName}`,
            `फोन: ${phone}`,
            `पिनकोड: ${pincode || "-"}`,
            `ठिकाण: ${location}`,
            `रक्कम: ${split.total > 0 ? `₹${split.total}` : "ठरल्याप्रमाणे"}`,
            `कमिशन (20%): ₹${split.commissionAmount}`,
            `प्रोव्हायडर पेआउट: ${formatPayoutText(split.providerPayout)}`,
            `तपशील: ${combinedNotes}`,
          ].join("\n"),
        }),
      }).catch(() => null);
      emailSent = Boolean(emailRes && emailRes.ok);
    }

    const waToken = env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN;
    let whatsappSent = false;
    if (waToken && env.WHATSAPP_PHONE_NUMBER_ID && env.ADMIN_WHATSAPP) {
      const waRes = await fetch(
        `https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${waToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            to: normalizeWaPhone(env.ADMIN_WHATSAPP),
            type: "text",
            text: {
              body: `Bharat Sewa Sathi #${created.id}\nसेवा: ${category}\nपिनकोड: ${pincode || "-"}\nनाव: ${customerName} (${phone})\n${combinedNotes}\nरक्कम: ${split.total > 0 ? `₹${split.total}` : "ठरल्याप्रमाणे"} | कमिशन: ₹${split.commissionAmount}`,
            },
          }),
        }
      ).catch(() => null);
      whatsappSent = Boolean(waRes && waRes.ok);
    }

    return json(
      {
        ok: true,
        booking_id: created.id,
        pincode,
        service_id: serviceId,
        commission_amount: split.commissionAmount,
        provider_payout: split.providerPayout,
        email_sent: emailSent,
        whatsapp_sent: whatsappSent,
        provider_notify: providerNotify,
      },
      201
    );
  } catch (err) {
    return json({ error: err.message || "सर्व्हरमध्ये त्रुटी आली." }, 500);
  }
}

async function handleVerifyPaid(request, env) {
  try {
    if (!isAdmin(request, env)) {
      return json({ ok: false, error: "Unauthorized (अवैध ADMIN_API_KEY)." }, 401);
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ ok: false, error: "अवैध JSON डेटा." }, 400);
    }

    const supabaseUrl = sbBase(env);
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return json({ ok: false, error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
    }

    const bookingsTable = env.BOOKINGS_TABLE || "bookings";

    let filterQuery = "";
    if (body.id) {
      filterQuery = `id=eq.${encodeURIComponent(String(body.id).trim())}`;
    } else if (body.booking_code) {
      filterQuery = `booking_code=eq.${encodeURIComponent(String(body.booking_code).trim())}`;
    } else {
      return json({ ok: false, error: "id किंवा booking_code आवश्यक आहे." }, 400);
    }

    const lookupRes = await fetch(
      `${supabaseUrl}/rest/v1/${bookingsTable}?${filterQuery}&limit=1`,
      { headers: sbHeaders(env) }
    );
    const existingRows = await lookupRes.json().catch(() => []);
    const existing = Array.isArray(existingRows) ? existingRows[0] : null;

    if (!lookupRes.ok || !existing) {
      return json({ ok: false, error: "ऑर्डर डेटाबेसमध्ये सापडली नाही." }, 404);
    }

    const baseAmount =
      Number(body.total_amount) > 0
        ? Number(body.total_amount)
        : Number(existing.total_amount || existing.amount || existing.estimated_amount || 0);
    const split = calcSplit(baseAmount, travelFromNotes(existing.notes));

    const patchRes = await fetch(
      `${supabaseUrl}/rest/v1/${bookingsTable}?id=eq.${encodeURIComponent(existing.id)}`,
      {
        method: "PATCH",
        headers: sbHeaders(env, { Prefer: "return=representation" }),
        body: JSON.stringify({
          status: "paid",
          payment_status: "paid",
          utr_or_ref: body.utr_or_ref || existing.utr_or_ref || null,
          total_amount: split.total,
          commission_rate: split.commissionRate,
          commission_amount: split.commissionAmount,
          provider_payout: split.providerPayout,
        }),
      }
    );

    if (!patchRes.ok) {
      const details = await patchRes.text();
      return json({ ok: false, error: "ऑर्डर अपडेट झाली नाही.", details }, 500);
    }

    const updatedRows = await patchRes.json();
    const updated = Array.isArray(updatedRows) ? updatedRows[0] : existing;

    const targetPhone = normalizeWaPhone(
      body.customer_phone || existing.customer_phone || existing.phone || ""
    );
    const waToken = env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN;
    let whatsappSent = false;
    let whatsappResponse = null;
    let whatsappSkipReason = null;

    if (waToken && env.WHATSAPP_PHONE_NUMBER_ID && targetPhone) {
      const waRes = await fetch(
        `https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${waToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            to: targetPhone,
            type: "text",
            text: {
              body: `Bharat Sewa Sathi: तुमचे पेमेंट (${split.total > 0 ? `₹${split.total}` : "पडताळलेले"}) पडताळले गेले आहे. ऑर्डर ID: #${updated.id}`,
            },
          }),
        }
      );
      whatsappResponse = await waRes.json().catch(() => null);
      whatsappSent = waRes.ok;
    } else {
      whatsappSkipReason = "WhatsApp token / phone_number_id / customer phone उपलब्ध नाही.";
    }

    await fetch(
      `${supabaseUrl}/rest/v1/${bookingsTable}?id=eq.${encodeURIComponent(existing.id)}`,
      {
        method: "PATCH",
        headers: sbHeaders(env),
        body: JSON.stringify({ whatsapp_sent: whatsappSent }),
      }
    ).catch(() => null);

    // पेमेंट पडताळल्यावरच कारागिरांना "पेमेंट पडताळलेले आहे" असा संदेश
    const providerNotify = await notifyProvidersPaymentVerified(env, updated, split).catch(
      () => null
    );

    return json({
      ok: true,
      order_id: updated.id,
      booking_code: updated.booking_code || null,
      payment_status: "paid",
      total_amount: split.total,
      commission_amount: split.commissionAmount,
      provider_payout: split.providerPayout,
      whatsapp_sent: whatsappSent,
      whatsapp_skip_reason: whatsappSkipReason,
      whatsapp_response: whatsappResponse,
      provider_notify: providerNotify,
    });
  } catch (err) {
    return json({ ok: false, error: err.message || "सर्व्हरमध्ये त्रुटी आली." }, 500);
  }
}

// ===================== संपर्क आणि संदेश =====================

function isAdmin(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return Boolean(env.ADMIN_API_KEY) && token === env.ADMIN_API_KEY;
}

function sbHeaders(env, extra) {
  return {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    ...(extra || {}),
  };
}

function sbBase(env) {
  return String(env.SUPABASE_URL || "")
    .replace(/\/+$/, "")
    .replace(/\/rest\/v1$/, "");
}

async function handleContacts(request, env, url) {
  try {
    if (!isAdmin(request, env)) {
      return json({ ok: false, error: "Unauthorized (अवैध ADMIN_API_KEY)." }, 401);
    }
    if (!sbBase(env) || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return json({ ok: false, error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
    }
    const table = `${sbBase(env)}/rest/v1/msg_contacts`;

    if (request.method === "GET") {
      const res = await fetch(`${table}?select=*&order=created_at.desc&limit=1000`, {
        headers: sbHeaders(env),
      });
      const rows = await res.json().catch(() => []);
      if (!res.ok) return json({ ok: false, error: "यादी मिळाली नाही.", details: rows }, 500);
      return json({ ok: true, contacts: rows });
    }

    if (request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return json({ ok: false, error: "अवैध JSON डेटा." }, 400);
      }
      const name = String(body.name || "").trim().slice(0, 80);
      const phone = String(body.phone || "").replace(/\D/g, "");
      const phoneType = body.phone_type === "basic" ? "basic" : "smart";
      const category = String(body.category || "इतर").trim().slice(0, 40);
      if (!name || phone.length !== 10) {
        return json({ ok: false, error: "नाव आणि 10 अंकी नंबर आवश्यक आहे." }, 400);
      }
      const res = await fetch(table, {
        method: "POST",
        headers: sbHeaders(env, { Prefer: "return=representation" }),
        body: JSON.stringify({ name, phone, phone_type: phoneType, category }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 409) {
        return json({ ok: false, error: "हा नंबर आधीच यादीत आहे." }, 409);
      }
      if (!res.ok) return json({ ok: false, error: "संपर्क जतन झाला नाही.", details: data }, 500);
      return json({ ok: true, contact: Array.isArray(data) ? data[0] : data }, 201);
    }

    if (request.method === "DELETE") {
      const id = String(url.searchParams.get("id") || "").trim();
      if (!UUID_REGEX.test(id)) return json({ ok: false, error: "अवैध id." }, 400);
      const res = await fetch(`${table}?id=eq.${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: sbHeaders(env),
      });
      if (!res.ok) return json({ ok: false, error: "संपर्क काढला गेला नाही." }, 500);
      return json({ ok: true });
    }

    return json({ ok: false, error: "Method not allowed" }, 405);
  } catch (err) {
    return json({ ok: false, error: err.message || "सर्व्हरमध्ये त्रुटी आली." }, 500);
  }
}

const BROADCAST_BATCH = 40;

async function handleBroadcast(request, env) {
  try {
    if (!isAdmin(request, env)) {
      return json({ ok: false, error: "Unauthorized (अवैध ADMIN_API_KEY)." }, 401);
    }
    const waToken = env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN;
    if (!waToken || !env.WHATSAPP_PHONE_NUMBER_ID) {
      return json({ ok: false, error: "WhatsApp token / phone_number_id सेट नाही." }, 500);
    }
    if (!sbBase(env) || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return json({ ok: false, error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ ok: false, error: "अवैध JSON डेटा." }, 400);
    }

    const type = ["order", "work", "ad"].includes(body.type) ? body.type : null;
    const message = String(body.message || "").trim().slice(0, 900);
    const media = String(body.media_url || "").trim();
    const offset = Math.max(0, parseInt(body.offset, 10) || 0);
    if (!type || !message) {
      return json({ ok: false, error: "संदेशाचा प्रकार आणि मजकूर आवश्यक आहे." }, 400);
    }
    if (media && !/^https:\/\//i.test(media)) {
      return json({ ok: false, error: "Audio/video लिंक https:// ने सुरू व्हायला हवी." }, 400);
    }

    const listRes = await fetch(
      `${sbBase(env)}/rest/v1/msg_contacts?select=name,phone&phone_type=eq.smart&order=created_at.asc&offset=${offset}&limit=${BROADCAST_BATCH}`,
      { headers: sbHeaders(env) }
    );
    const people = await listRes.json().catch(() => []);
    if (!listRes.ok || !Array.isArray(people)) {
      return json({ ok: false, error: "यादी मिळाली नाही." }, 500);
    }

    const tplName =
      (type === "order" && env.WA_TEMPLATE_ORDER) ||
      (type === "work" && env.WA_TEMPLATE_WORK) ||
      (type === "ad" && env.WA_TEMPLATE_AD) ||
      "";
    const tplLang = env.WA_TEMPLATE_LANG || "mr";

    let sent = 0;
    let failed = 0;
    let firstError = null;

    for (const p of people) {
      const toPhone = normalizeWaPhone(p.phone);
      const personal = message.split("{नाव}").join(p.name);
      const fullText = media ? `${personal}\n${media}` : personal;
      const payload = tplName
        ? {
            messaging_product: "whatsapp",
            to: toPhone,
            type: "template",
            template: {
              name: tplName,
              language: { code: tplLang },
              components: [
                {
                  type: "body",
                  parameters: [
                    { type: "text", text: p.name },
                    { type: "text", text: fullText.replace(/\s*\n+\s*/g, " ").slice(0, 1000) },
                  ],
                },
              ],
            },
          }
        : {
            messaging_product: "whatsapp",
            to: toPhone,
            type: "text",
            text: { body: fullText, preview_url: true },
          };

      const waRes = await fetch(
        `https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${waToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      ).catch(() => null);

      if (waRes && waRes.ok) {
        sent += 1;
      } else {
        failed += 1;
        if (!firstError) {
          const e = waRes ? await waRes.json().catch(() => null) : null;
          firstError = (e && e.error && e.error.message) || "WhatsApp ला पोहोचता आले नाही.";
        }
      }
    }

    return json({
      ok: true,
      used_template: Boolean(tplName),
      sent,
      failed,
      first_error: firstError,
      next_offset: people.length === BROADCAST_BATCH ? offset + BROADCAST_BATCH : null,
    });
  } catch (err) {
    return json({ ok: false, error: err.message || "सर्व्हरमध्ये त्रुटी आली." }, 500);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

// ===== ऑर्डर आली की योग्य कारागिरांना WhatsApp =====
const SERVICE_LABELS = {
  construction: "बांधकाम",
  electrical: "इलेक्ट्रिकल",
  water: "पाणी/प्लंबिंग",
};

function serviceLabel(cat) {
  return SERVICE_LABELS[cat] || "इतर";
}

async function handleOrdersList(request, env) {
  if (!isAdmin(request, env)) {
    return json({ ok: false, error: "Unauthorized (अवैध ADMIN_API_KEY)." }, 401);
  }
  if (!sbBase(env) || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return json({ ok: false, error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
  }
  const table = env.BOOKINGS_TABLE || "bookings";
  const res = await fetch(
    `${sbBase(env)}/rest/v1/${table}?select=id,service_category,customer_name,location,pincode,provider_payout,created_at&order=created_at.desc&limit=30`,
    { headers: sbHeaders(env) }
  );
  const rows = await res.json().catch(() => []);
  if (!res.ok) return json({ ok: false, error: "ऑर्डर यादी मिळाली नाही." }, 500);
  return json({ ok: true, orders: rows });
}

async function handleOrderNotify(request, env) {
  if (!isAdmin(request, env)) {
    return json({ ok: false, error: "Unauthorized (अवैध ADMIN_API_KEY)." }, 401);
  }
  if (!sbBase(env) || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return json({ ok: false, error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
  }
  const body = await request.json().catch(() => null);
  const id = String((body && body.id) || "").trim();
  if (!id) return json({ ok: false, error: "ऑर्डर id आवश्यक आहे." }, 400);
  const table = env.BOOKINGS_TABLE || "bookings";
  const res = await fetch(
    `${sbBase(env)}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}&limit=1`,
    { headers: sbHeaders(env) }
  );
  const rows = await res.json().catch(() => []);
  if (!res.ok || !Array.isArray(rows) || !rows[0]) {
    return json({ ok: false, error: "ऑर्डर सापडली नाही." }, 404);
  }
  const order = rows[0];
  const isPaid = order.payment_status === "paid" || order.status === "paid";
  const split = calcSplit(order.total_amount || order.estimated_amount || 0, travelFromNotes(order.notes));
  const r = isPaid
    ? await notifyProvidersPaymentVerified(env, order, split)
    : await notifyProviders(env, order);
  return json({ ok: true, payment_verified: isPaid, ...r });
}

async function sendWaToSmartProviders(env, categoryLabel, text) {
  const waToken = env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN;
  if (!waToken || !env.WHATSAPP_PHONE_NUMBER_ID) {
    return { matched: 0, sent: 0, failed: 0, first_error: "WhatsApp सेट नाही", basic_skipped: 0 };
  }
  const res = await fetch(
    `${sbBase(env)}/rest/v1/msg_contacts?select=name,phone,phone_type&category=eq.${encodeURIComponent(categoryLabel)}&limit=30`,
    { headers: sbHeaders(env) }
  );
  const list = await res.json().catch(() => []);
  const people = Array.isArray(list) ? list : [];
  const smart = people.filter((p) => p.phone_type === "smart");

  const tpl = env.WA_TEMPLATE_ORDER || "";
  const errs = (
    await Promise.all(
      smart.map(async (p) => {
        const toPhone = normalizeWaPhone(p.phone);
        const payload = tpl
          ? {
              messaging_product: "whatsapp",
              to: toPhone,
              type: "template",
              template: {
                name: tpl,
                language: { code: env.WA_TEMPLATE_LANG || "mr" },
                components: [
                  {
                    type: "body",
                    parameters: [
                      { type: "text", text: p.name },
                      { type: "text", text: text.replace(/\n/g, " | ").slice(0, 1000) },
                    ],
                  },
                ],
              },
            }
          : {
              messaging_product: "whatsapp",
              to: toPhone,
              type: "text",
              text: { body: text },
            };
        const r = await fetch(
          `https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${waToken}`, "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }
        ).catch(() => null);
        if (r && r.ok) return null;
        const e = r ? await r.json().catch(() => null) : null;
        return (e && e.error && e.error.message) || "WhatsApp ला पोहोचता आले नाही.";
      })
    )
  ).filter(Boolean);

  return {
    matched: people.length,
    sent: smart.length - errs.length,
    failed: errs.length,
    first_error: errs[0] || null,
    basic_skipped: people.length - smart.length,
  };
}

async function notifyProviders(env, b) {
  const label = serviceLabel(b.service_category || b.service_type);
  const area = formatAreaOnly(b.location || b.site_address);
  const detail = workDetail(b.notes);
  const text = [
    `नवीन काम #${String(b.id).slice(0, 8)}`,
    `सेवा: ${label}`,
    detail ? `काम: ${detail}` : null,
    `परिसर: ${area} (सविस्तर पत्ता पडताळणीनंतर दिला जाईल)`,
    `तुम्हाला मिळतील: ${payoutTextWithTravel(b.provider_payout, travelFromNotes(b.notes))}`,
    "काम घ्यायचे असल्यास या नंबरवर उत्तर द्या.",
  ]
    .filter(Boolean)
    .join("\n");
  return sendWaToSmartProviders(env, label, text);
}

async function notifyProvidersPaymentVerified(env, order, split) {
  const label = serviceLabel(order.service_category || order.service_type);
  const area = formatAreaOnly(order.location || order.site_address);
  const detail = workDetail(order.notes);
  const payoutText = payoutTextWithTravel(split ? split.providerPayout : order.provider_payout, travelFromNotes(order.notes));
  const text = [
    `पेमेंट पडताळलेले काम #${String(order.id).slice(0, 8)}`,
    `सेवा: ${label}`,
    detail ? `काम: ${detail}` : null,
    `परिसर: ${area} (नेमके location टीमकडून पडताळून दिले जाईल)`,
    `तुम्हाला मिळतील: ${payoutText}, काम पूर्ण झाल्यावर ग्राहकाच्या पुष्टीनंतर २४ तासांत.`,
    "काम घ्यायचे असल्यास या नंबरवर उत्तर द्या.",
  ]
    .filter(Boolean)
    .join("\n");
  return sendWaToSmartProviders(env, label, text);
}
