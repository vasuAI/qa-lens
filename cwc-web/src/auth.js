/** Same test account the QA modules store under Test data. The web agent types these into Login. */
export const TEST_ACCOUNT = {
  email: "devang.singh8@appinventiv.com",
  password: "Test@123",
};

const KEY = "cwc-web-session";

export function isSignedIn() {
  return localStorage.getItem(KEY) === "1";
}

export function signIn(email, password) {
  const ok =
    email.trim().toLowerCase() === TEST_ACCOUNT.email && password === TEST_ACCOUNT.password;
  if (ok) localStorage.setItem(KEY, "1");
  return ok;
}

export function signOut() {
  localStorage.removeItem(KEY);
}
