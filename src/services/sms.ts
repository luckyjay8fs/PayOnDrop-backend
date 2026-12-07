import { getBackendEnv } from "../config/env.js";

export interface SmsResult {
  ok: boolean;
  mode: "live" | "mock";
  to: string;
  messageId?: string;
  cost?: string;
  error?: string;
}

function resolveAfricasTalkingUrl(username: string, overrideUrl: string): string {
  if (overrideUrl) return overrideUrl.replace(/\/$/, "");
  return username === "sandbox"
    ? "https://api.sandbox.africastalking.com"
    : "https://api.africastalking.com";
}

export async function sendSms(
  phone254: string,
  message: string
): Promise<SmsResult> {
  const env = getBackendEnv();
  const to = phone254.startsWith("+") ? phone254 : `+${phone254}`;

  if (!env.atApiKey) {
    console.log(
      "[PayOnDrop SMS Mock]",
      JSON.stringify({ to, from: env.atSenderId || "(shared)", message })
    );
    return {
      ok: true,
      mode: "mock",
      to,
      messageId: `mock_sms_${Date.now()}`,
      cost: "KES 0.00 (mock)",
    };
  }

  try {
    const baseUrl = resolveAfricasTalkingUrl(env.atUsername, env.atBaseUrl);
    const params = new URLSearchParams({
      username: env.atUsername,
      to,
      message,
    });
    // Only include custom sender ID if configured; otherwise Africa's Talking uses its shared sender ID
    if (env.atSenderId) {
      params.set("from", env.atSenderId);
    }

    const res = await fetch(`${baseUrl}/version1/messaging`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        apiKey: env.atApiKey,
      },
      body: params.toString(),
    });

    const data = (await res.json()) as {
      SMSMessageData?: {
        Message?: string;
        Recipients?: Array<{
          statusCode?: number;
          status?: string;
          messageId?: string;
          cost?: string;
        }>;
      };
    };

    const recipient = data.SMSMessageData?.Recipients?.[0];
    const isSuccess =
      res.ok &&
      recipient &&
      (recipient.statusCode === 101 ||
        recipient.statusCode === 100 ||
        recipient.status?.toLowerCase() === "success");

    if (!isSuccess) {
      return {
        ok: false,
        mode: "live",
        to,
        error:
          recipient?.status ??
          data.SMSMessageData?.Message ??
          `Africa's Talking HTTP ${res.status}`,
      };
    }

    return {
      ok: true,
      mode: "live",
      to,
      messageId: recipient.messageId,
      cost: recipient.cost,
    };
  } catch (err) {
    return {
      ok: false,
      mode: "live",
      to,
      error: err instanceof Error ? err.message : "Failed to send SMS.",
    };
  }
}

export function buildBuyerPinMessage(params: {
  itemName: string;
  shortCode: string;
  releasePin: string;
}): string {
  return `PayOnDrop: Payment held for ${params.itemName} (p/${params.shortCode}). Your Release PIN is ${params.releasePin}. Share this PIN ONLY after receiving and inspecting your order.`;
}

export function buildRiderDispatchMessage(params: {
  itemName: string;
  shortCode: string;
  verifyUrl: string;
}): string {
  return `PayOnDrop Delivery: Order #${params.shortCode} (${params.itemName}) has been dispatched. Open ${params.verifyUrl} upon delivery to enter the buyer's 4-digit Release PIN.`;
}

export async function sendBuyerPinSms(params: {
  buyerPhone: string;
  itemName: string;
  shortCode: string;
  releasePin: string;
}): Promise<SmsResult> {
  return sendSms(
    params.buyerPhone,
    buildBuyerPinMessage({
      itemName: params.itemName,
      shortCode: params.shortCode,
      releasePin: params.releasePin,
    })
  );
}

export async function sendRiderDispatchSms(params: {
  riderPhone: string;
  itemName: string;
  shortCode: string;
  verifyUrl: string;
}): Promise<SmsResult> {
  return sendSms(
    params.riderPhone,
    buildRiderDispatchMessage({
      itemName: params.itemName,
      shortCode: params.shortCode,
      verifyUrl: params.verifyUrl,
    })
  );
}
