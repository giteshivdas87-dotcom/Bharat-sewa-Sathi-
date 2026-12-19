const ALLOWED_CATEGORIES = new Set([
  "construction",
  "electrical",
  "water",
  "govt_scheme",
  "other",
]);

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

    return json({ error: "Not Found" }, 404);
  },
};

async function handleCreateBooking(request, env) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ error: "अवैध JSON डेटा." }, 400);
    }

    const category = String(body.service_category || "").trim();
    const customerName = String(body.customer_name || "").trim();
    const phone = String(body.phone || "").replace(/\D/g, "");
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
      estimatedAmount <= 0
    ) {
      return json({ error: "कृपया सर्व आवश्यक माहिती योग्य भरा." }, 400);
    }

    const supabaseUrl = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return json({ error: "Supabase secrets कॉन्फिगर केलेले नाहीत." }, 500);
    }

    const commissionRate = 0.2;
    const commissionAmount = Math.round(estimatedAmount * commissionRate * 100) / 100;
    const providerPayout = Math.round((estimatedAmount - commissionAmount) * 100) / 100;

    // 1. Supabase REST API मध्ये public.orders वर बुकिंग सेव्ह करा
    const dbRes = await fetch(`${supabaseUrl}/rest/v1/orders`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        service_category: category,
        customer_name: customerName,
        phone,
        location,
        notes,
        estimated_amount: estimatedAmount,
        commission_rate: commissionRate,
        commission_amount: commissionAmount,
        provider_payout: providerPayout,
        status: "pending",
      }),
    });

    if (!dbRes.ok) {
      const details = await dbRes.text();
      return json(
        {
          error: "Supabase मध्ये बुकिंग सेव्ह झाले नाही.",
          status: dbRes.status,
          details,
        },
        500
      );
    }

    const rows = await dbRes.json();
    const created = Array.isArray(rows) ? rows[0] : rows;

    // 2. Resend ईमेल अलर्ट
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
            `नाव: ${customerName}`,
            `फोन: ${phone}`,
            `ठिकाण: ${location}`,
            `रक्कम: ₹${estimatedAmount}`,
            `कमिशन (20%): ₹${commissionAmount}`,
            `प्रोव्हायडर पेआउट: ₹${providerPayout}`,
            `तपशील: ${notes || "-"}`,
          ].join("\n"),
        }),
      }).catch(() => null);
      emailSent = Boolean(emailRes && emailRes.ok);
    }

    // 3. Meta WhatsApp Cloud API अलर्ट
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
              body: `Bharat Sewa Sathi #${created.id}\nसेवा: ${category}\nनाव: ${customerName} (${phone})\nठिकाण: ${location}\nरक्कम: ₹${estimatedAmount} | कमिशन: ₹${commissionAmount}`,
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
        commission_amount: commissionAmount,
        provider_payout: providerPayout,
        email_sent: emailSent,
        whatsapp_sent: whatsappSent,
      },
      201
    );
  } catch (err) {
    return json({ error: err.message || "सर्व्हरमध्ये त्रुटी आली." }, 500);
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
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
