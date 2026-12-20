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

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}
