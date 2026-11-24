/**
 * Portal login: users and sessions in Postgres, passwords hashed with scrypt.
 * Every page, server action and file route calls requireUser(); proxy.ts only does a fast cookie check.
 *
 * Roles:
 *   ADMIN  – everything, plus managing users
 *   QA     – edit inputs, run agents, review cases and issues, send to Jira
 *   VIEWER – read-only (can export CSV)
 */
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { Role } from "@prisma/client";
import { db } from "./db";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
export const SESSION_COOKIE = "qa_session";
const SESSION_DAYS = 7;
const RANK: Record<Role, number> = { VIEWER: 0, QA: 1, ADMIN: 2 };
export const ROLES: Role[] = ["ADMIN", "QA", "VIEWER"];
export const ROLE_LABEL: Record<Role, string> = { ADMIN: "Admin", QA: "QA", VIEWER: "Viewer" };

export type CurrentUser = { id: string; name: string; email: string; role: Role };

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string) {
  const [alg, salt, key] = stored.split("$");
  if (alg !== "scrypt" || !salt || !key) return false;
  const want = Buffer.from(key, "base64");
  const got = await scrypt(password, Buffer.from(salt, "base64"), want.length);
  return timingSafeEqual(want, got);
}

export function passwordProblem(password: string) {
  if (password.length < 10) return "Password must be at least 10 characters.";
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) return "Password must contain letters and numbers.";
  return null;
}

const tokenId = (token: string) => createHash("sha256").update(token).digest("hex");

export async function startSession(userId: string) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await db.session.create({ data: { id: tokenId(token), userId, expiresAt } });
  await db.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: expiresAt,
  });
}

export async function endSession() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await db.session.deleteMany({ where: { id: tokenId(token) } });
  jar.delete(SESSION_COOKIE);
}

/** The signed-in user, or null. Reads the request cookie, so call it inside a Suspense boundary. */
export async function getUser(): Promise<CurrentUser | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const s = await db.session.findUnique({ where: { id: tokenId(token) }, include: { user: true } });
  if (!s || s.expiresAt < new Date()) return null;
  return { id: s.user.id, name: s.user.name, email: s.user.email, role: s.user.role };
}

export const can = (user: CurrentUser | null, role: Role) => !!user && RANK[user.role] >= RANK[role];

/** For pages and server actions: sends signed-out users to /login and stops users without the role. */
export async function requireUser(role: Role = "VIEWER"): Promise<CurrentUser> {
  const user = await getUser();
  if (!user) redirect("/login");
  if (!can(user, role)) throw new Error(`This needs the ${ROLE_LABEL[role]} role. Ask an admin for access.`);
  return user;
}

/** For route handlers: returns a 401/403 response instead of redirecting. */
export async function apiUser(role: Role = "VIEWER"): Promise<CurrentUser | Response> {
  const user = await getUser();
  if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
  if (!can(user, role)) return Response.json({ error: `This needs the ${ROLE_LABEL[role]} role.` }, { status: 403 });
  return user;
}

// Simple in-memory brake on password guessing: 5 failures per email per 15 minutes.
const failures = new Map<string, number[]>();
export function tooManyAttempts(email: string) {
  const now = Date.now();
  const recent = (failures.get(email) ?? []).filter((t) => now - t < 15 * 60_000);
  failures.set(email, recent);
  return recent.length >= 5;
}
export function recordFailure(email: string) {
  failures.set(email, [...(failures.get(email) ?? []), Date.now()]);
}
export function clearFailures(email: string) {
  failures.delete(email);
}
