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

    // ===== नवीन: संपर्क यादी आणि सर्वांना संदेश =====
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

function calcSplit(amount) {
  const total = Math.round((Number(amount) || 0) * 100) / 100;
  const commissionRate = 0.2;
  const commissionAmount = Math.round(total * commissionRate * 100) / 100;
  const providerPayout = Math.round((total - commissionAmount) * 100) / 100;
  return { total, commissionRate, commissionAmount, providerPayout };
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
    const estimatedAmount = Number(body.estimated_amount);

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

    const supabaseUrl = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return json({ error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
    }

    const split = calcSplit(estimatedAmount);
    const combinedNotes = [
      `ठिकाण: ${location}`,
      pincode ? `पिनकोड: ${pincode}` : null,
      notes || null,
    ]
      .filter(Boolean)
      .join(" | ");

    // तुमच्या सध्याच्या bookings टेबलनुसार insert (हवे असल्यास env.BOOKINGS_TABLE = "orders" ठेवता येईल)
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
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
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

    await notifyProviders(env, created).catch(() => null);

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
            `रक्कम: ₹${split.total}`,
            `कमिशन (20%): ₹${split.commissionAmount}`,
            `प्रोव्हायडर पेआउट: ₹${split.providerPayout}`,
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
            to: env.ADMIN_WHATSAPP,
            type: "text",
            text: {
              body: `Bharat Sewa Sathi #${created.id}\nसेवा: ${category}\nपिनकोड: ${pincode || "-"}\nनाव: ${customerName} (${phone})\n${combinedNotes}\nरक्कम: ₹${split.total} | कमिशन: ₹${split.commissionAmount}`,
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
      },
      201
    );
  } catch (err) {
    return json({ error: err.message || "सर्व्हरमध्ये त्रुटी आली." }, 500);
  }
}

async function handleVerifyPaid(request, env) {
  try {
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!env.ADMIN_API_KEY || token !== env.ADMIN_API_KEY) {
      return json({ ok: false, error: "Unauthorized (अवैध ADMIN_API_KEY)." }, 401);
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ ok: false, error: "अवैध JSON डेटा." }, 400);
    }

    const supabaseUrl = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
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

    const lookupRes = await fetch(`${supabaseUrl}/rest/v1/${bookingsTable}?${filterQuery}&limit=1`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
    });
    const existingRows = await lookupRes.json().catch(() => []);
    const existing = Array.isArray(existingRows) ? existingRows[0] : null;

    if (!lookupRes.ok || !existing) {
      return json({ ok: false, error: "ऑर्डर डेटाबेसमध्ये सापडली नाही." }, 404);
    }

    const baseAmount =
      Number(body.total_amount) > 0
        ? Number(body.total_amount)
        : Number(existing.total_amount || existing.amount || existing.estimated_amount || 0);
    const split = calcSplit(baseAmount);

    const patchRes = await fetch(
      `${supabaseUrl}/rest/v1/${bookingsTable}?id=eq.${encodeURIComponent(existing.id)}`,
      {
        method: "PATCH",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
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

    const targetPhone = String(
      body.customer_phone || existing.customer_phone || existing.phone || ""
    ).replace(/\D/g, "");
    const waToken = env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN;
    let whatsappSent = false;
    let whatsappResponse = null;
    let whatsappSkipReason = null;

    if (waToken && env.WHATSAPP_PHONE_NUMBER_ID && targetPhone) {
      const toPhone = targetPhone.length === 10 ? `91${targetPhone}` : targetPhone;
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
            to: toPhone,
            type: "text",
            text: {
              body: `Bharat Sewa Sathi: तुमचे पेमेंट (₹${split.total}) पडताळले गेले आहे. ऑर्डर ID: #${updated.id}`,
            },
          }),
        }
      );
      whatsappResponse = await waRes.json().catch(() => null);
      whatsappSent = waRes.ok;
    } else {
      whatsappSkipReason = "WhatsApp token / phone_number_id / customer phone उपलब्ध नाही.";
    }

    await fetch(`${supabaseUrl}/rest/v1/${bookingsTable}?id=eq.${encodeURIComponent(existing.id)}`, {
      method: "PATCH",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ whatsapp_sent: whatsappSent }),
    }).catch(() => null);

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
    });
  } catch (err) {
    return json({ ok: false, error: err.message || "सर्व्हरमध्ये त्रुटी आली." }, 500);
  }
}

// ===================== नवीन भाग: संपर्क आणि संदेश =====================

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
  return String(env.SUPABASE_URL || "").replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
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

// Cloudflare free plan मध्ये एका request मध्ये ~50 बाह्य calls ची मर्यादा असते,
// म्हणून एका वेळी 40 जणांना पाठवतो; बाकीच्यांसाठी next_offset परत येतो.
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

    // फक्त smartphone वाल्यांना WhatsApp जातो
    const listRes = await fetch(
      `${sbBase(env)}/rest/v1/msg_contacts?select=name,phone&phone_type=eq.smart&order=created_at.asc&offset=${offset}&limit=${BROADCAST_BATCH}`,
      { headers: sbHeaders(env) }
    );
    const people = await listRes.json().catch(() => []);
    if (!listRes.ok || !Array.isArray(people)) {
      return json({ ok: false, error: "यादी मिळाली नाही." }, 500);
    }

    // Meta ने मंजूर केलेल्या template चे नाव (Worker variables मध्ये) असेल तर ते वापरतो,
    // नसेल तर साधा text संदेश (हा फक्त test नंबर किंवा 24 तासांच्या आतील संभाषणात चालतो).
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
      const personal = message.split("{नाव}").join(p.name);
      const fullText = media ? `${personal}\n${media}` : personal;
      const payload = tplName
        ? {
            messaging_product: "whatsapp",
            to: `91${p.phone}`,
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
            to: `91${p.phone}`,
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

// ===== नवीन: ऑर्डर आली की योग्य कारागिरांना WhatsApp =====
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
  const r = await notifyProviders(env, rows[0]);
  return json({ ok: true, ...r });
}

async function notifyProviders(env, b) {
  const waToken = env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN;
  if (!waToken || !env.WHATSAPP_PHONE_NUMBER_ID) {
    return { matched: 0, sent: 0, failed: 0, first_error: "WhatsApp सेट नाही" };
  }
  const label = serviceLabel(b.service_category || b.service_type);
  const res = await fetch(
    `${sbBase(env)}/rest/v1/msg_contacts?select=name,phone,phone_type&category=eq.${encodeURIComponent(label)}&limit=30`,
    { headers: sbHeaders(env) }
  );
  const list = await res.json().catch(() => []);
  const people = Array.isArray(list) ? list : [];
  const smart = people.filter((p) => p.phone_type === "smart");

  const text = [
    `नवीन काम #${String(b.id).slice(0, 8)}`,
    `सेवा: ${label}`,
    `ठिकाण: ${b.location || b.site_address || "-"}${b.pincode ? ` (${b.pincode})` : ""}`,
    `तुमचे पेमेंट: ₹${b.provider_payout || "-"}`,
    `ग्राहक: ${b.customer_name || "-"} (${b.phone || b.customer_phone || "-"})`,
    "काम घ्यायचे असल्यास ग्राहकाला कॉल करा.",
  ].join("\n");

  const tpl = env.WA_TEMPLATE_ORDER || "";
  const errs = (
    await Promise.all(
      smart.map(async (p) => {
        const payload = tpl
          ? {
              messaging_product: "whatsapp",
              to: `91${p.phone}`,
              type: "template",
              template: {
                name: tpl,
                language: { code: env.WA_TEMPLATE_LANG || "mr" },
                components: [
                  {
                    type: "body",
                    parameters: [
                      { type: "text", text: p.name },
                      { type: "text", text: text.replace(/\n/g, " | ") },
                    ],
                  },
                ],
              },
            }
          : {
              messaging_product: "whatsapp",
              to: `91${p.phone}`,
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
