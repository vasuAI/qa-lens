"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import {
  clearFailures,
  endSession,
  hashPassword,
  passwordProblem,
  recordFailure,
  requireUser,
  ROLES,
  startSession,
  tooManyAttempts,
  verifyPassword,
} from "@/lib/auth";

export type FormState = { ok: boolean; message: string } | null;
const str = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();
const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

export async function login(_prev: FormState, fd: FormData): Promise<FormState> {
  const email = str(fd, "email").toLowerCase();
  const password = String(fd.get("password") ?? "");
  if (!email || !password) return { ok: false, message: "Enter your email and password." };
  if (tooManyAttempts(email)) return { ok: false, message: "Too many failed attempts. Try again in 15 minutes." };
  const user = await db.user.findUnique({ where: { email } });
  // Same message for an unknown email and a wrong password, so accounts cannot be discovered.
  if (!user || !(await verifyPassword(password, user.passwordHash))) {
    recordFailure(email);
    return { ok: false, message: "Email or password is wrong." };
  }
  clearFailures(email);
  await startSession(user.id);
  const next = str(fd, "next");
  redirect(next.startsWith("/") && !next.startsWith("//") ? next : "/");
}

export async function logout() {
  await endSession();
  redirect("/login");
}

/** Creates the first admin. Only works while there are no users at all. */
export async function setupAdmin(_prev: FormState, fd: FormData): Promise<FormState> {
  if ((await db.user.count()) > 0) return { ok: false, message: "Setup is already done. Sign in instead." };
  const name = str(fd, "name");
  const email = str(fd, "email").toLowerCase();
  const password = String(fd.get("password") ?? "");
  if (!name || !emailOk(email)) return { ok: false, message: "Enter your name and a valid email." };
  const bad = passwordProblem(password);
  if (bad) return { ok: false, message: bad };
  const user = await db.user.create({ data: { name, email, role: "ADMIN", passwordHash: await hashPassword(password) } });
  await startSession(user.id);
  redirect("/");
}

export async function createUser(_prev: FormState, fd: FormData): Promise<FormState> {
  await requireUser("ADMIN");
  const name = str(fd, "name");
  const email = str(fd, "email").toLowerCase();
  const role = str(fd, "role") as Role;
  const password = String(fd.get("password") ?? "");
  if (!name || !emailOk(email)) return { ok: false, message: "Enter a name and a valid email." };
  if (!ROLES.includes(role)) return { ok: false, message: "Pick a role." };
  const bad = passwordProblem(password);
  if (bad) return { ok: false, message: bad };
  if (await db.user.findUnique({ where: { email } })) return { ok: false, message: "A user with this email already exists." };
  await db.user.create({ data: { name, email, role, passwordHash: await hashPassword(password) } });
  revalidatePath("/users");
  return { ok: true, message: `Added ${name}. Share the password with them privately; they can change it after signing in.` };
}

export async function setUserRole(fd: FormData) {
  const me = await requireUser("ADMIN");
  const id = str(fd, "userId");
  const role = str(fd, "role") as Role;
  if (!ROLES.includes(role)) return;
  if (id === me.id && role !== "ADMIN") throw new Error("You cannot remove your own admin role.");
  await db.user.update({ where: { id }, data: { role } });
  revalidatePath("/users");
}

export async function deleteUser(fd: FormData) {
  const me = await requireUser("ADMIN");
  const id = str(fd, "userId");
  if (id === me.id) throw new Error("You cannot delete yourself.");
  await db.user.delete({ where: { id } }); // sessions go with it (cascade)
  revalidatePath("/users");
}

export async function resetPassword(_prev: FormState, fd: FormData): Promise<FormState> {
  await requireUser("ADMIN");
  const id = str(fd, "userId");
  const password = String(fd.get("password") ?? "");
  const bad = passwordProblem(password);
  if (bad) return { ok: false, message: bad };
  await db.user.update({ where: { id }, data: { passwordHash: await hashPassword(password) } });
  await db.session.deleteMany({ where: { userId: id } }); // sign them out everywhere
  return { ok: true, message: "Password changed; the user was signed out everywhere." };
}

export async function changeOwnPassword(_prev: FormState, fd: FormData): Promise<FormState> {
  const me = await requireUser();
  const current = String(fd.get("current") ?? "");
  const password = String(fd.get("password") ?? "");
  const user = await db.user.findUniqueOrThrow({ where: { id: me.id } });
  if (!(await verifyPassword(current, user.passwordHash))) return { ok: false, message: "Current password is wrong." };
  const bad = passwordProblem(password);
  if (bad) return { ok: false, message: bad };
  await db.user.update({ where: { id: me.id }, data: { passwordHash: await hashPassword(password) } });
  return { ok: true, message: "Password changed." };
}
