export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Content-Type": "application/json; charset=utf-8",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === "GET") {
      return new Response(
        JSON.stringify({
          ok: true,
          app: "Bharat Sewa Sathi API",
          status: "running",
        }),
        { status: 200, headers: corsHeaders }
      );
    }

    if (request.method !== "POST") {
      return new Response(
        JSON.stringify({ ok: false, error: "फक्त POST किंवा GET विनंती मान्य आहे." }),
        { status: 405, headers: corsHeaders }
      );
    }

    try {
      const body = await request.json();
      const bookingId = body.id || body.booking_id || null;
      const bookingCode = body.booking_code || null;
      const paymentStatus = body.payment_status || "paid";
      const utrRef = body.utr_or_ref || body.utr_number || body.utr || null;

      if (!bookingId && !bookingCode) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "id किंवा booking_code आवश्यक आहे.",
          }),
          { status: 400, headers: corsHeaders }
        );
      }

      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "Cloudflare Secret मध्ये SUPABASE_URL किंवा SUPABASE_SERVICE_ROLE_KEY सेट नाही.",
          }),
          { status: 500, headers: corsHeaders }
        );
      }

      const cleanSupabaseUrl = env.SUPABASE_URL
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/rest\/v1$/i, "");

      // १. Supabase मधून बुकिंग रेकॉर्ड मिळवणे
      const filterQuery = bookingId
        ? `id=eq.${encodeURIComponent(bookingId)}`
        : `booking_code=eq.${encodeURIComponent(bookingCode)}`;

      const getUrl = `${cleanSupabaseUrl}/rest/v1/service_bookings?${filterQuery}&select=*`;
      const getRes = await fetch(getUrl, {
        method: "GET",
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
        },
      });

      const bookings = await getRes.json();
      if (!getRes.ok || !Array.isArray(bookings) || bookings.length === 0) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "बुकिंग रेकॉर्ड सापडला नाही.",
            details: bookings,
          }),
          { status: 404, headers: corsHeaders }
        );
      }

      const booking = bookings[0];

      // २. एकूण रकमेवर २०% कमिशन आणि ८०% पुरवठादार वाटा मोजणे
      const totalAmount = Number(
        body.total_amount ?? booking.total_amount ?? 0
      );
      const commissionRate = 20;
      const commissionAmount = Number(((totalAmount * 20) / 100).toFixed(2));
      const providerPayout = Number((totalAmount - commissionAmount).toFixed(2));
      const paidAt = new Date().toISOString();

      // ३. Supabase मधील service_bookings अपडेट करणे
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
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify(updatePayload),
      });

      const updatedRows = await patchRes.json();
      if (!patchRes.ok) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "Supabase मध्ये रेकॉर्ड अपडेट करताना त्रुटी आली.",
            details: updatedRows,
          }),
          { status: 500, headers: corsHeaders }
        );
      }

      // ४. Meta WhatsApp Cloud API द्वारे मराठी मेसेज (कमिशनचा उल्लेख न करता)
      let whatsappSent = false;
      let whatsappResponse = null;
      let whatsappSkipReason = null;

      const targetPhone = formatIndianPhone(
        body.phone ||
          body.customer_phone ||
          booking.customer_phone ||
          booking.phone ||
          env.TEST_WHATSAPP_PHONE
      );

      const waToken = (env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN || "").trim();
      const waPhoneNumberId = (env.WHATSAPP_PHONE_NUMBER_ID || "").trim();

      if (paymentStatus !== "paid") {
        whatsappSkipReason = `payment_status is '${paymentStatus}', expected 'paid'`;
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
        const codeText = booking.booking_code || booking.id;

        const marathiMessage =
          `नमस्कार! भारत सेवा साथी वर तुमचे बुकिंग (${codeText}) यशस्वी झाले आहे.\n` +
          `सेवा: ${serviceName}\n` +
          `एकूण रक्कम: ₹${totalAmount.toFixed(2)}\n` +
          `पेमेंट स्थिती: पेड (Paid)\n` +
          `आमच्या सेवेचा लाभ घेतल्याबद्दल धन्यवाद!`;

        const waUrl = `https://graph.facebook.com/v21.0/${waPhoneNumberId}/messages`;
        const waRes = await fetch(waUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${waToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: targetPhone,
            type: "text",
            text: {
              preview_url: false,
              body: marathiMessage,
            },
          }),
        });

        whatsappResponse = await waRes.json();
        whatsappSent = waRes.ok;

        if (!whatsappSent) {
          whatsappSkipReason = "Meta WhatsApp API returned error";
        } else {
          await fetch(patchUrl, {
            method: "PATCH",
            headers: {
              apikey: env.SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ whatsapp_sent: true }),
          });
        }
      }

      const finalBooking = updatedRows[0] || booking;

      return new Response(
        JSON.stringify({
          ok: true,
          booking_id: booking.id,
          booking_code: booking.booking_code,
          payment_status: paymentStatus,
          total_amount: totalAmount,
          commission_rate: commissionRate,
          commission_amount: finalBooking.commission_amount ?? commissionAmount,
          provider_payout: finalBooking.provider_payout ?? providerPayout,
          whatsapp_sent: whatsappSent,
          whatsapp_skip_reason: whatsappSkipReason,
          whatsapp_response: whatsappResponse,
          updated_booking: finalBooking,
        }),
        { status: 200, headers: corsHeaders }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "सर्व्हरवर अनपेक्षित त्रुटी आली.",
          message: err.message,
        }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};

function formatIndianPhone(rawPhone) {
  if (!rawPhone) return null;
  const digits = String(rawPhone).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 10) return `91${digits}`;
  return digits;
}
