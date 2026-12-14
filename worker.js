export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === "GET") {
      return new Response(
        JSON.stringify({
          ok: true,
          service: "bharat-sewa-sathi-api",
          status: "ready",
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    try {
      const body = await request.json();
      const bookingId = body.id || body.booking_id;
      const bookingCode = body.booking_code;

      if (!bookingId && !bookingCode) {
        return new Response(
          JSON.stringify({ error: "id किंवा booking_code आवश्यक आहे." }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const requiredEnv = [
        "PHONE_NUMBER_ID",
        "WHATSAPP_TOKEN",
        "SUPABASE_URL",
        "SUPABASE_SERVICE_ROLE_KEY",
      ];
      for (const key of requiredEnv) {
        if (!env[key]) {
          return new Response(
            JSON.stringify({ error: `Missing environment secret: ${key}` }),
            {
              status: 500,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            }
          );
        }
      }

      const supabaseBase = env.SUPABASE_URL.replace(/\/+$/, "");
      const filter = bookingId
        ? `id=eq.${encodeURIComponent(bookingId)}`
        : `booking_code=eq.${encodeURIComponent(bookingCode)}`;

      const selectUrl = `${supabaseBase}/rest/v1/service_bookings?${filter}&select=*&limit=1`;
      const sbRes = await fetch(selectUrl, {
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        },
      });

      const rows = await sbRes.json();
      if (!sbRes.ok || !Array.isArray(rows) || rows.length === 0) {
        return new Response(
          JSON.stringify({
            error: "service_bookings मध्ये रेकॉर्ड सापडला नाही.",
            details: rows,
          }),
          {
            status: 404,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const booking = rows[0];
      const totalAmount = Number(
        booking.total_amount ?? booking.amount ?? booking.price ?? 0
      );

      if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
        return new Response(
          JSON.stringify({
            error: "रेकॉर्डमधील रक्कम (total_amount / amount) वैध नाही.",
          }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const platformCommission = Number((totalAmount * 0.2).toFixed(2));
      const providerPayout = Number((totalAmount - platformCommission).toFixed(2));
      const nextPaymentStatus =
        body.payment_status || booking.payment_status || "paid";

      const patchUrl = `${supabaseBase}/rest/v1/service_bookings?id=eq.${encodeURIComponent(
        booking.id
      )}`;
      const patchRes = await fetch(patchUrl, {
        method: "PATCH",
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify({
          payment_status: nextPaymentStatus,
          platform_commission: platformCommission,
          provider_payout: providerPayout,
        }),
      });

      const updatedRows = await patchRes.json();
      if (!patchRes.ok) {
        return new Response(
          JSON.stringify({
            error: "Supabase रेकॉर्ड अपडेट करता आला नाही.",
            details: updatedRows,
          }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const codeText = booking.booking_code || booking.id;
      const serviceText =
        booking.service_name ||
        booking.service_type ||
        booking.category ||
        "सेवा";
      const customerName = booking.customer_name || "ग्राहक";
      const providerName = booking.provider_name || "पुरवठादार";
      const locationText = booking.location || booking.address || "";

      const customerPhone = normalizeIndianPhone(
        booking.customer_phone || booking.phone || body.customer_phone
      );
      const providerPhone = normalizeIndianPhone(
        booking.provider_phone || body.provider_phone
      );

      const whatsappResults = {};

      if (customerPhone) {
        const customerMsg =
          `नमस्कार ${customerName}, भारत सेवा साथीवर तुमचे पेमेंट यशस्वी झाले आहे.\n` +
          `बुकिंग क्र.: ${codeText}\n` +
          `सेवा: ${serviceText}\n` +
          `एकूण रक्कम: ₹${totalAmount}\n` +
          (locationText ? `ठिकाण: ${locationText}\n` : "") +
          `आमचा पुरवठादार लवकरच तुमच्याशी संपर्क साधेल.`;

        whatsappResults.customer = await sendWhatsAppText(
          env.PHONE_NUMBER_ID,
          env.WHATSAPP_TOKEN,
          customerPhone,
          customerMsg
        );
      }

      if (providerPhone) {
        const providerMsg =
          `नमस्कार ${providerName}, भारत सेवा साथीवर नवीन बुकिंग कन्फर्म झाले आहे.\n` +
          `बुकिंग क्र.: ${codeText}\n` +
          `सेवा: ${serviceText}\n` +
          (locationText ? `ठिकाण: ${locationText}\n` : "") +
          `तुमची देय रक्कम: ₹${providerPayout}\n` +
          `कृपया ग्राहकाशी संपर्क साधून काम पूर्ण करा.`;

        whatsappResults.provider = await sendWhatsAppText(
          env.PHONE_NUMBER_ID,
          env.WHATSAPP_TOKEN,
          providerPhone,
          providerMsg
        );
      }

      return new Response(
        JSON.stringify({
          ok: true,
          booking_id: booking.id,
          booking_code: codeText,
          payment_status: nextPaymentStatus,
          total_amount: totalAmount,
          platform_commission: platformCommission,
          provider_payout: providerPayout,
          whatsapp: whatsappResults,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({ error: err.message || "Unexpected error" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }
  },
};

function normalizeIndianPhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return null;
}

async function sendWhatsAppText(phoneNumberId, token, to, bodyText) {
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: {
        preview_url: false,
        body: bodyText,
      },
    }),
  });

  const data = await res.json();
  return { ok: res.ok, status: res.status, to, response: data };
}
// v1
// v2
// build 1
// build
