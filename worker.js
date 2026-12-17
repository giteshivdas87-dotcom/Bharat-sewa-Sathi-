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

    const url = new URL(request.url);
    const isPayPath =
      url.pathname === "/api/pay" ||
      url.pathname === "/pay" ||
      url.pathname === "/";

    if (request.method === "GET") {
      return reply({
        ok: true,
        app: "Bharat Sewa Sathi API",
        status: "running",
        endpoints: ["GET /", "POST /api/pay", "POST /pay"],
      });
    }

    if (request.method !== "POST" || !isPayPath) {
      return reply(
        { ok: false, error: "फक्त POST विनंती (उदा. /api/pay) मान्य आहे." },
        405
      );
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
      const orderId = body.id || body.order_id || body.booking_id || null;
      const orderCode = body.booking_code || body.order_no || null;
      const paymentStatus = String(body.payment_status || "paid").toLowerCase();
      const utrRef = body.utr_or_ref || body.utr_number || body.utr || null;
      const resend = body.resend === true;

      const allowedStatuses = ["paid", "pending", "failed", "refunded"];
      if (!allowedStatuses.includes(paymentStatus)) {
        return reply({ ok: false, error: "payment_status अमान्य आहे." }, 400);
      }

      if (!orderId && !orderCode) {
        return reply(
          { ok: false, error: "id किंवा booking_code / order_no आवश्यक आहे." },
          400
        );
      }

      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
        return reply(
          {
            ok: false,
            error:
              "Cloudflare Secret मध्ये SUPABASE_URL किंवा SUPABASE_SERVICE_ROLE_KEY सेट नाही.",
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

      const filterQuery = orderId
        ? `id=eq.${encodeURIComponent(orderId)}`
        : `or=(booking_code.eq.${encodeURIComponent(orderCode)},order_no.eq.${encodeURIComponent(orderCode)})`;

      const getRes = await fetch(
        `${cleanSupabaseUrl}/rest/v1/orders?${filterQuery}&select=*&limit=1`,
        { method: "GET", headers: sbHeaders }
      );

      const orders = await getRes.json();
      if (!getRes.ok || !Array.isArray(orders) || orders.length === 0) {
        return reply(
          { ok: false, error: "ऑर्डर रेकॉर्ड सापडला नाही.", details: orders },
          404
        );
      }

      const order = orders[0];

      const rawAmount =
        body.total_amount ??
        body.amount ??
        body.price ??
        order.total_amount ??
        order.amount ??
        order.price ??
        0;

      const totalAmount = Number(rawAmount);
      if (!Number.isFinite(totalAmount) || totalAmount < 0) {
        return reply({ ok: false, error: "रक्कम अमान्य आहे." }, 400);
      }

      const commissionRate = 20;
      const commissionAmount = Number(((totalAmount * commissionRate) / 100).toFixed(2));
      const providerAmount = Number((totalAmount - commissionAmount).toFixed(2));
      const paidAt = new Date().toISOString();

      const updatePayload = {
        price: totalAmount,
        amount: totalAmount,
        total_amount: totalAmount,
        commission_rate: commissionRate,
        commission: commissionAmount,
        owner_commission: commissionAmount,
        commission_amount: commissionAmount,
        provider_payout: providerAmount,
        provider_amount: providerAmount,
        payment_status: paymentStatus,
        payout_status: paymentStatus === "paid" ? "paid" : (order.payout_status || "pending"),
        status:
          paymentStatus === "paid"
            ? "paid"
            : order.status
              ? String(order.status).toLowerCase()
              : "pending",
        paid_at: paymentStatus === "paid" ? paidAt : order.paid_at,
      };

      if (utrRef) {
        updatePayload.utr_or_ref = utrRef;
      }

      const patchUrl = `${cleanSupabaseUrl}/rest/v1/orders?id=eq.${encodeURIComponent(order.id)}`;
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
            error: "Supabase मध्ये orders रेकॉर्ड अपडेट करताना त्रुटी आली.",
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
        order.customer_phone ||
          order.mobile ||
          body.customer_phone ||
          env.TEST_WHATSAPP_PHONE
      );

      const waToken = (env.WHATSAPP_ACCESS_TOKEN || env.WHATSAPP_TOKEN || "").trim();
      const waPhoneNumberId = (env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
      const templateName = (env.WHATSAPP_TEMPLATE_NAME || "booking_confirmation").trim();

      if (paymentStatus !== "paid") {
        whatsappSkipReason = `payment_status is '${paymentStatus}', expected 'paid'`;
      } else if (order.whatsapp_sent === true && order.payment_status === "paid" && !resend) {
        whatsappSkipReason =
          "मेसेज आधीच पाठवला आहे (पुन्हा पाठवण्यासाठी resend: true द्या)";
      } else if (!waPhoneNumberId) {
        whatsappSkipReason = "WHATSAPP_PHONE_NUMBER_ID missing";
      } else if (!waToken) {
        whatsappSkipReason = "WHATSAPP_ACCESS_TOKEN missing";
      } else if (!targetPhone) {
        whatsappSkipReason = "targetPhone missing";
      } else {
        const serviceName = order.service_name || "सेवा";
        const codeText = String(order.booking_code || order.order_no || order.id);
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

      const finalOrder = updatedRows[0] || order;

      return reply({
        ok: true,
        order_id: order.id,
        booking_code: finalOrder.booking_code || finalOrder.order_no || order.id,
        payment_status: paymentStatus,
        total_amount: totalAmount,
        commission_rate: commissionRate,
        commission_amount: finalOrder.commission_amount ?? commissionAmount,
        provider_amount: finalOrder.provider_amount ?? providerAmount,
        provider_payout: finalOrder.provider_payout ?? providerAmount,
        whatsapp_sent: whatsappSent,
        whatsapp_mode: whatsappMode,
        whatsapp_skip_reason: whatsappSkipReason,
        whatsapp_template_error: whatsappTemplateError,
        whatsapp_response: whatsappResponse,
        updated_order: finalOrder,
      });
    } catch (err) {
      return reply(
        {
          ok: false,
          error: "सर्व्हरवर अनपेक्षित त्रुटी आली.",
          message: err.message,
        },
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
