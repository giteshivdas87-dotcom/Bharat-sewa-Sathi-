export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Content-Type": "application/json; charset=utf-8",
    };

    const reply = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: corsHeaders });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === "GET") {
      return reply({ ok: true, app: "Bharat Sewa Sathi API", status: "running" });
    }

    if (request.method !== "POST") {
      return reply({ ok: false, error: "फक्त POST किंवा GET विनंती मान्य आहे." }, 405);
    }

    if (!env.ADMIN_API_KEY) {
      return reply({ ok: false, error: "सर्व्हरवर ADMIN_API_KEY सेट नाही." }, 500);
    }
    const authHeader = request.headers.get("Authorization") || "";
    const providedKey = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (!safeEqual(providedKey, env.ADMIN_API_KEY.trim())) {
      return reply({ ok: false, error: "परवानगी नाही (Unauthorized)." }, 401);
    }

    try {
      const body = await request.json();
      const bookingId = body.id || body.booking_id || null;
      const bookingCode = body.booking_code || null;
      const paymentStatus = body.payment_status || "paid";
      const utrRef = body.utr_or_ref || body.utr_number || body.utr || null;
      const resend = body.resend === true;

      const allowedStatuses = ["paid", "pending", "failed", "refunded"];
      if (!allowedStatuses.includes(paymentStatus)) {
        return reply({ ok: false, error: "payment_status अमान्य आहे." }, 400);
      }

      if (!bookingId && !bookingCode) {
        return reply({ ok: false, error: "id किंवा booking_code आवश्यक आहे." }, 400);
      }

      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
        return reply(
          {
            ok: false,
            error: "Cloudflare Secret मध्ये SUPABASE_URL किंवा SUPABASE_SERVICE_ROLE_KEY सेट नाही.",
          },
          500
        );
      }

      const cleanSupabaseUrl = env.SUPABASE_URL
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/rest\/v1$/i, "");

      const sbHeaders = {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
      };

      const filterQuery = bookingId
        ? `id=eq.${encodeURIComponent(bookingId)}`
        : `booking_code=eq.${encodeURIComponent(bookingCode)}`;

      const getRes = await fetch(
        `${cleanSupabaseUrl}/rest/v1/service_bookings?${filterQuery}&select=*`,
        { method: "GET", headers: sbHeaders }
      );

      const bookings = await getRes.json();
      if (!getRes.ok || !Array.isArray(bookings) || bookings.length === 0) {
        return reply({ ok: false, error: "बुकिंग रेकॉर्ड सापडला नाही.", details: bookings }, 404);
      }

      const booking = bookings[0];

      const totalAmount = Number(body.total_amount ?? booking.total_amount ?? 0);
      if (!Number.isFinite(totalAmount) || totalAmount < 0) {
        return reply({ ok: false, error: "total_amount अमान्य आहे." }, 400);
      }
      const commissionRate = 20;
      const commissionAmount = Number(((totalAmount * commissionRate) / 100).toFixed(2));
      const providerPayout = Number((totalAmount - commissionAmount).toFixed(2));
      const paidAt = new Date().toISOString();

      const updatePayload = {
        total_amount: totalAmount,
        commission_rate: commissionRate,
        payment_status: paymentStatus,
        paid_at: paymentStatus === "paid" ? paidAt : booking.paid_at,
      };
      if (utrRef) {
        updatePayload.utr_or_ref = utrRef;
      }

      const patchUrl = `${cleanSupabaseUrl}/rest/v1/service_bookings?id=eq.${encodeURIComponent(
        booking.id
      )}`;
      const patchRes = await fetch(patchUrl, {
        method: "PATCH",
        headers: { ...sbHeaders, Prefer: "return=representation" },
        body: JSON.stringify(updatePayload),
      });

      const updatedRows = await patchRes.json();
      if (!patchRes.ok) {
        return reply(
          {
            ok: false,
            error: "Supabase मध्ये रेकॉर्ड अपडेट करताना त्रुटी आली.",
            details: updatedRows,
          },
          500
        );
      }

      let whatsappSent = false;
      let whatsappResponse = null;
      let whatsappSkipReason = null;
      let whatsappMode = null;
      let whatsappTemplateError = null;

      const targetPhone = formatIndianPhone(
        booking.customer_phone ||
          booking.phone ||
          body.customer_phone ||
          env.TEST_WHATSAPP_PHONE
      );

      const waToken = (env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN || "").trim();
      const waPhoneNumberId = (env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
      const templateName = (env.WHATSAPP_TEMPLATE_NAME || "booking_confirmation").trim();

      if (paymentStatus !== "paid") {
        whatsappSkipReason = `payment_status is '${paymentStatus}', expected 'paid'`;
      } else if (booking.whatsapp_sent === true && booking.payment_status === "paid" && !resend) {
        whatsappSkipReason = "मेसेज आधीच पाठवला आहे (पुन्हा पाठवण्यासाठी resend: true द्या)";
      } else if (!waPhoneNumberId) {
        whatsappSkipReason = "WHATSAPP_PHONE_NUMBER_ID missing";
      } else if (!waToken) {
        whatsappSkipReason = "WHATSAPP_ACCESS_TOKEN missing";
      } else if (!targetPhone) {
        whatsappSkipReason = "targetPhone missing";
      } else {
        const serviceName =
          booking.service_category ||
          booking.service_name ||
          booking.service_type ||
          "सेवा";
        const codeText = String(booking.booking_code || booking.id);
        const amountText = totalAmount.toFixed(2);

        const waUrl = `https://graph.facebook.com/v21.0/${waPhoneNumberId}/messages`;
        const sendWa = async (payload) => {
          const res = await fetch(waUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${waToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          return { ok: res.ok, data };
        };

        let result = await sendWa({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: targetPhone,
          type: "template",
          template: {
            name: templateName,
            language: { code: "mr" },
            components: [
              {
                type: "body",
                parameters: [
                  { type: "text", text: codeText },
                  { type: "text", text: String(serviceName) },
                  { type: "text", text: amountText },
                ],
              },
            ],
          },
        });
        whatsappMode = "template";

        if (!result.ok) {
          whatsappTemplateError = result.data;
          const marathiMessage =
            `नमस्कार! भारत सेवा साथी वर तुमचे बुकिंग (${codeText}) यशस्वी झाले आहे.\n` +
            `सेवा: ${serviceName}\n` +
            `एकूण रक्कम: ₹${amountText}\n` +
            `पेमेंट स्थिती: पेड\n` +
            `धन्यवाद!`;
          result = await sendWa({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: targetPhone,
            type: "text",
            text: { preview_url: false, body: marathiMessage },
          });
          whatsappMode = "text";
        }

        whatsappResponse = result.data;
        whatsappSent = result.ok;

        if (!whatsappSent) {
          whatsappSkipReason = "Meta WhatsApp API returned error";
        } else {
          await fetch(patchUrl, {
            method: "PATCH",
            headers: sbHeaders,
            body: JSON.stringify({ whatsapp_sent: true }),
          });
        }
      }

      const finalBooking = updatedRows[0] || booking;

      return reply({
        ok: true,
        booking_id: booking.id,
        booking_code: booking.booking_code,
        payment_status: paymentStatus,
        total_amount: totalAmount,
        commission_rate: commissionRate,
        commission_amount: finalBooking.commission_amount ?? commissionAmount,
        provider_payout: finalBooking.provider_payout ?? providerPayout,
        whatsapp_sent: whatsappSent,
        whatsapp_mode: whatsappMode,
        whatsapp_skip_reason: whatsappSkipReason,
        whatsapp_template_error: whatsappTemplateError,
        whatsapp_response: whatsappResponse,
        updated_booking: finalBooking,
      });
    } catch (err) {
      return reply(
        { ok: false, error: "सर्व्हरवर अनपेक्षित त्रुटी आली.", message: err.message },
        500
      );
    }
  },
};

function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function formatIndianPhone(rawPhone) {
  if (!rawPhone) return null;
  const digits = String(rawPhone).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 10) return `91${digits}`;
  return digits;
}
