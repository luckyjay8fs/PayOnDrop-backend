import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Load backend/.env first, then fallback to workspace root .env if present
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

export function getBackendEnv() {
  const port = Number(process.env.PORT ?? 4000);
  const frontendUrl = process.env.FRONTEND_URL ?? "http://localhost:3000";

  const supabaseUrl =
    process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const supabaseAnonKey =
    process.env.SUPABASE_ANON_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    "";
  const supabaseServiceRoleKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? "";

  const isSupabaseConfigured =
    Boolean(supabaseUrl && supabaseAnonKey) &&
    !supabaseUrl.includes("your-project.supabase.co") &&
    supabaseAnonKey !== "your-anon-key";

  return {
    port,
    frontendUrl,
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    isSupabaseConfigured,
    intasendPublishableKey: process.env.INTASEND_PUBLISHABLE_KEY ?? "",
    intasendSecretKey: process.env.INTASEND_SECRET_KEY ?? "",
    intasendBaseUrl:
      process.env.INTASEND_BASE_URL ?? "https://sandbox.intasend.com",
    intasendMock: process.env.INTASEND_MOCK === "true",
    useMockGateway: process.env.USE_MOCK_GATEWAY !== "false",
    kopoKopoBaseUrl:
      process.env.KOPOKOPO_BASE_URL ?? "https://sandbox.kopokopo.com",
    kopoKopoClientId: process.env.KOPOKOPO_CLIENT_ID ?? "",
    kopoKopoClientSecret: process.env.KOPOKOPO_CLIENT_SECRET ?? "",
    kopoKopoApiKey: process.env.KOPOKOPO_API_KEY ?? "",
    kopoKopoTillNumber: process.env.KOPOKOPO_TILL_NUMBER ?? "",
    adminUserId: process.env.ADMIN_USER_ID ?? "",
    atApiKey: process.env.AT_API_KEY ?? "",
    atUsername: process.env.AT_USERNAME ?? "sandbox",
    atSenderId: process.env.AT_SENDER_ID?.trim() ?? "",
    atBaseUrl: process.env.AT_BASE_URL?.trim() ?? "",
    cronSecret: process.env.CRON_SECRET?.trim() ?? "",
    autoReleaseHours: Math.min(
      168,
      Math.max(1, Number(process.env.AUTO_RELEASE_HOURS ?? 24) || 24)
    ),
  };
}
