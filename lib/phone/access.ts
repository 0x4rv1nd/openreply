import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { prisma } from "@/lib/db/client";
import { getEncryptionKeyHex } from "@/lib/env";
import { limiter } from "@/lib/integrations/auth";
import { ApiError } from "@/lib/integrations/http";

// A PIN has only a million values, so it is never the only thing in the way:
// the link itself is random, and wrong tries lock the dashboard.
const MAX_TRIES = 5;
const LOCK_SECONDS = 15 * 60;
const MAX_TRIES_PER_DAY = 30;
export const SESSION_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_COOKIE = "orp_phone";

const hmac = (purpose: string, value: string) =>
  createHmac("sha256", Buffer.from(getEncryptionKeyHex(), "hex")).update(`${purpose}:${value}`).digest("base64url");
const same = (a: string, b: string) => {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
};

export const newSlug = () => randomBytes(16).toString("base64url");

/** Why the PIN is refused, or null. */
export function pinProblem(pin: string) {
  if (!/^\d{6}$/.test(pin)) return "The PIN must be exactly 6 digits.";
  if (/^(\d)\1{5}$/.test(pin) || "01234567890".includes(pin) || "09876543210".includes(pin))
    return "That PIN is too easy to guess. Choose another one.";
  return null;
}

// Keyed with ENCRYPTION_KEY first: a leaked database alone cannot reveal it.
const digest = (pin: string, salt: string) => scryptSync(hmac("phone-pin", pin), salt, 32).toString("base64url");
export function hashPin(pin: string) {
  const salt = randomBytes(16).toString("base64url");
  return `${salt}.${digest(pin, salt)}`;
}
export function verifyPin(pin: string, stored: string) {
  const [salt = "", hash = ""] = stored.split(".");
  return same(digest(pin, salt), hash);
}

type Dashboard = { workspaceId: string; version: number };
export function signSession({ workspaceId, version }: Dashboard, now = Date.now()) {
  const body = `${workspaceId}.${version}.${now + SESSION_SECONDS * 1000}`;
  return `${body}.${hmac("phone-session", body)}`;
}
export function validSession(value: string | undefined, { workspaceId, version }: Dashboard, now = Date.now()) {
  const at = value?.lastIndexOf(".") ?? -1;
  if (!value || at < 0) return false;
  const body = value.slice(0, at);
  if (!same(value.slice(at + 1), hmac("phone-session", body))) return false;
  const [id, ver, expires] = body.split(".");
  return id === workspaceId && ver === String(version) && Number(expires) > now;
}

/** Counts a try before the PIN is checked, so parallel guesses cannot slip by. */
export async function checkPin(dashboard: { workspaceId: string; pinHash: string }, pin: string) {
  const keys = [`phone-pin:${dashboard.workspaceId}`, `phone-pin-day:${dashboard.workspaceId}`];
  let tries: number, today: number;
  try {
    [tries, today] = (await (await limiter()).eval(
      'local a=redis.call("INCR",KEYS[1]); if a==1 then redis.call("EXPIRE",KEYS[1],ARGV[1]) end; local b=redis.call("INCR",KEYS[2]); if b==1 then redis.call("EXPIRE",KEYS[2],86400) end; return {a,b}',
      2, ...keys, LOCK_SECONDS
    )) as [number, number];
  } catch {
    throw new ApiError("Sign-in is unavailable right now. Try again in a minute.", 503);
  }
  if (today > MAX_TRIES_PER_DAY) throw new ApiError("Too many wrong PINs today. Try again tomorrow, or change the PIN in OpenReply settings.", 429);
  if (tries > MAX_TRIES) throw new ApiError("Too many wrong PINs. Wait 15 minutes, then try again.", 429);
  if (!verifyPin(pin, dashboard.pinHash)) {
    const left = MAX_TRIES - tries;
    throw new ApiError(left ? `Wrong PIN. ${left} ${left === 1 ? "try" : "tries"} left.` : "Wrong PIN. Wait 15 minutes, then try again.", 401);
  }
  await clearTries(dashboard.workspaceId);
}

export async function clearTries(workspaceId: string) {
  await (await limiter()).eval('return redis.call("DEL",KEYS[1],KEYS[2])', 2, `phone-pin:${workspaceId}`, `phone-pin-day:${workspaceId}`).catch(() => undefined);
}

export function findDashboard(slug: string) {
  return /^[\w-]{22}$/.test(slug) ? prisma.phoneDashboard.findUnique({ where: { slug } }) : Promise.resolve(null);
}

export async function isUnlocked(dashboard: Dashboard) {
  return validSession((await cookies()).get(SESSION_COOKIE)?.value, dashboard);
}

export async function requirePhone(slug: string) {
  const dashboard = await findDashboard(slug);
  if (!dashboard) throw new ApiError("Not found", 404);
  if (!(await isUnlocked(dashboard))) throw new ApiError("Enter your PIN", 401);
  return dashboard.workspaceId;
}
