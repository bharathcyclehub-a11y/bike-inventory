import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { isStagingOrNonProductionRuntime } from "./safety-guard";

const log = createLogger("integrations:petpooja");

const PETPOOJA_SESSION_KEY = "petpooja_live_session_v1";
const AWS_STATIC_ACCESS_TOKEN = "605ab775311eeee0ffa2c1d999e2968474f5381d";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";

export interface PetpoojaSessionConfig {
  refreshToken: string;
  csrfToken: string;
  jwtToken: string | null;
  jwtExpiresAtMs: number;
  userId: number;
  username: string;
  email: string;
  organizationId: number;
  organizationName: string;
  hoId: number;
  uniqueCode: string;
  lastRefreshedAt: string | null;
  lastRefreshError: string | null;
}

const INITIAL_SESSION: PetpoojaSessionConfig = {
  refreshToken: "e2732a0a58a7a5bcf39a042a1482fc9154327ee62dd49604e2f8756f48dfb843",
  csrfToken: "323e65f30e0265ad7e98605adb4afaaed551b606222562cba1f1f5e1f7594d0c",
  jwtToken: null,
  jwtExpiresAtMs: 0,
  userId: 8723,
  username: "Syed Ibrahim",
  email: "bharathcyclehub@gmail.com",
  organizationId: 9360,
  organizationName: "Bharath Cycle Hub",
  hoId: 8365,
  uniqueCode: "upvri6cf",
  lastRefreshedAt: null,
  lastRefreshError: null,
};

export async function getPetpoojaSessionConfig(): Promise<PetpoojaSessionConfig> {
  const row = await prisma.appSetting.findUnique({ where: { key: PETPOOJA_SESSION_KEY } });
  if (row?.value) {
    try {
      const parsed = JSON.parse(row.value) as Partial<PetpoojaSessionConfig>;
      if (parsed.refreshToken && parsed.csrfToken) {
        return { ...INITIAL_SESSION, ...parsed };
      }
    } catch {
      // Fall back to initial session
    }
  }
  await prisma.appSetting.upsert({
    where: { key: PETPOOJA_SESSION_KEY },
    update: { value: JSON.stringify(INITIAL_SESSION) },
    create: { key: PETPOOJA_SESSION_KEY, value: JSON.stringify(INITIAL_SESSION) },
  });
  return INITIAL_SESSION;
}

export async function savePetpoojaSessionConfig(
  config: PetpoojaSessionConfig
): Promise<PetpoojaSessionConfig> {
  await prisma.appSetting.upsert({
    where: { key: PETPOOJA_SESSION_KEY },
    update: { value: JSON.stringify(config) },
    create: { key: PETPOOJA_SESSION_KEY, value: JSON.stringify(config) },
  });
  return config;
}

/**
 * Extracts `refresh_token` and `csrf_token` (or `Bearer` token) from a pasted Chrome "Copy as cURL"
 * or raw Cookie header string.
 */
export function parsePetpoojaCurlOrCookies(rawInput: string): {
  refreshToken?: string;
  csrfToken?: string;
  bearerToken?: string;
} {
  const refreshMatch = rawInput.match(/refresh_token=([a-fA-F0-9]{32,128})/);
  const csrfCookieMatch = rawInput.match(/csrf_token=([a-fA-F0-9]{32,128})/);
  const csrfHeaderMatch = rawInput.match(/x-csrf-token:\s*([a-fA-F0-9]{32,128})/i);
  const bearerMatch = rawInput.match(/Bearer\s+(eyJ[a-zA-Z0-9\-_]+\.[a-zA-Z0-9\-_]+\.[a-zA-Z0-9\-_]+)/);

  return {
    refreshToken: refreshMatch?.[1],
    csrfToken: csrfHeaderMatch?.[1] || csrfCookieMatch?.[1],
    bearerToken: bearerMatch?.[1],
  };
}

function decodeJwtExpMs(token: string): number {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return Date.now() + 45 * 60 * 1000;
    const payload = JSON.parse(Buffer.from(parts[1], "base64").toString("utf8")) as {
      exp?: number;
    };
    if (payload.exp) return payload.exp * 1000;
  } catch {
    // ignore
  }
  return Date.now() + 45 * 60 * 1000;
}

/**
 * Mints a fresh Bearer JWT from `https://payroll.petpooja.com/api/V1/authentication/refresh_token`
 * using the stored web cookies (`refresh_token` + `csrf_token`).
 */
export async function refreshPetpoojaJwt(
  force = false
): Promise<{ token: string; session: PetpoojaSessionConfig }> {
  const session = await getPetpoojaSessionConfig();
  if (isStagingOrNonProductionRuntime()) {
    log.debug("Petpooja mock mode active in non-production runtime");
    return { token: "MOCK-PETPOOJA-STAGING-TOKEN", session };
  }
  const now = Date.now();

  if (
    !force &&
    session.jwtToken &&
    session.jwtExpiresAtMs > now + 5 * 60 * 1000
  ) {
    return { token: session.jwtToken, session };
  }

  const cookieHeader = `refresh_token=${session.refreshToken}; csrf_token=${session.csrfToken}`;
  const res = await fetch(
    "https://payroll.petpooja.com/api/V1/authentication/refresh_token",
    {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
        cookie: cookieHeader,
        origin: "https://payroll.petpooja.com",
        referer: "https://payroll.petpooja.com/dashboard",
        "user-agent": DEFAULT_USER_AGENT,
        "x-csrf-token": session.csrfToken,
      },
      body: JSON.stringify({ access_token: AWS_STATIC_ACCESS_TOKEN }),
    }
  );

  const text = await res.text();
  let json: {
    status?: number;
    message?: string;
    token?: string;
    data?: {
      csrf_token?: string;
      refresh_token?: string;
      user_id?: number;
      username?: string;
      email?: string;
      organization_id?: number;
      organization_name?: string;
      ho_id?: number;
      unique_code?: string;
    };
  };
  try {
    json = JSON.parse(text);
  } catch {
    const errMsg = `Petpooja refresh_token returned non-JSON (HTTP ${res.status})`;
    log.error(errMsg);
    session.lastRefreshError = errMsg;
    await savePetpoojaSessionConfig(session);
    throw new Error(errMsg);
  }

  if (json.status !== 1 || !json.token) {
    const errMsg = json.message || "Petpooja token refresh failed";
    session.lastRefreshError = errMsg;
    await savePetpoojaSessionConfig(session);
    throw new Error(errMsg);
  }

  // Also check Set-Cookie in case refresh_token or csrf_token rotated
  const setCookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const sc of setCookies) {
    const rt = sc.match(/refresh_token=([a-fA-F0-9]{32,128})/);
    if (rt?.[1]) session.refreshToken = rt[1];
    const ct = sc.match(/csrf_token=([a-fA-F0-9]{32,128})/);
    if (ct?.[1]) session.csrfToken = ct[1];
  }

  if (json.data?.csrf_token) session.csrfToken = json.data.csrf_token;
  if (json.data?.refresh_token) session.refreshToken = json.data.refresh_token;
  if (json.data?.user_id) session.userId = json.data.user_id;
  if (json.data?.username) session.username = json.data.username;
  if (json.data?.email) session.email = json.data.email;
  if (json.data?.organization_id) session.organizationId = json.data.organization_id;
  if (json.data?.organization_name) session.organizationName = json.data.organization_name;
  if (json.data?.ho_id) session.hoId = json.data.ho_id;
  if (json.data?.unique_code) session.uniqueCode = json.data.unique_code;

  session.jwtToken = json.token;
  session.jwtExpiresAtMs = decodeJwtExpMs(json.token);
  session.lastRefreshedAt = new Date().toISOString();
  session.lastRefreshError = null;

  await savePetpoojaSessionConfig(session);
  log.info("Petpooja JWT refreshed via web cookies", {
    orgId: session.organizationId,
    orgName: session.organizationName,
    userId: session.userId,
  });

  return { token: json.token, session };
}

export async function callPetpoojaAws<T = unknown>(
  path: string,
  extraBody: Record<string, unknown> = {}
): Promise<T> {
  if (isStagingOrNonProductionRuntime()) {
    return { status: 1, statusCode: 200, mock: true, message: `Staging mock for ${path}`, data: [] } as unknown as T;
  }
  const { token, session } = await refreshPetpoojaJwt(false);
  const doCall = async (jwt: string) => {
    const res = await fetch(`https://attendanceinfo.petpooja.com${path}`, {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
        origin: "https://payroll.petpooja.com",
        referer: "https://payroll.petpooja.com/",
        "user-agent": DEFAULT_USER_AGENT,
      },
      body: JSON.stringify({
        access_token: AWS_STATIC_ACCESS_TOKEN,
        username: session.username,
        user_id: session.userId,
        device_type: "web",
        ...extraBody,
      }),
    });
    return res.json() as Promise<T>;
  };

  try {
    return await doCall(token);
  } catch {
    const refreshed = await refreshPetpoojaJwt(true);
    return await doCall(refreshed.token);
  }
}

export async function callPetpoojaNode<T = unknown>(
  path: string,
  bodyObj: Record<string, unknown> = {}
): Promise<T> {
  if (isStagingOrNonProductionRuntime()) {
    return { status: 1, statusCode: 200, mock: true, message: `Staging mock for ${path}`, data: [] } as unknown as T;
  }
  const { token } = await refreshPetpoojaJwt(false);
  const doCall = async (jwt: string) => {
    const res = await fetch(`https://payroll.petpooja.com/api${path}`, {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
        origin: "https://payroll.petpooja.com",
        referer: "https://payroll.petpooja.com/",
        "user-agent": DEFAULT_USER_AGENT,
      },
      body: JSON.stringify(bodyObj),
    });
    return res.json() as Promise<T>;
  };

  try {
    return await doCall(token);
  } catch {
    const refreshed = await refreshPetpoojaJwt(true);
    return await doCall(refreshed.token);
  }
}
