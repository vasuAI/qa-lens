// Demo "FoodGo" web app for trying the web agent. It has deliberate bugs:
//  1. Login: an empty form is sent to the server and comes back with no message.
//  2. About: a broken image, an image without alt text, and a link to a page that does not exist.
//  3. Pricing: a fixed-width table that breaks the layout on a phone.
//  4. Dashboard (after login): the orders API returns 500 and the page logs a JS error.
//  5. Cart (after login): applying an empty coupon is sent to the server and nothing is shown.
// The forgot-password form is correct (browser validation), as a control.

import { DEMO_WEB_ACCOUNT } from "@/lib/demo-spec";

const BASE = "/api/demo/web";

const css = `
  *{box-sizing:border-box} body{margin:0;font-family:Inter,Arial,sans-serif;color:#1d2433;background:#f6f7fb}
  header{display:flex;gap:24px;align-items:center;padding:20px 64px;background:#fff;border-bottom:1px solid #e3e6ef}
  header a{color:#1d2433;text-decoration:none;font-size:15px} header b{font-size:20px;margin-right:auto;color:#e8533f}
  main{max-width:1120px;margin:48px auto;padding:0 24px}
  .card{background:#fff;border:1px solid #e3e6ef;border-radius:12px;padding:32px;width:440px;margin:0 auto}
  h1{font-size:32px;font-weight:700;margin:0 0 8px} p.sub{color:#5b6478;font-size:16px;margin:0 0 24px}
  label{display:block;font-size:14px;font-weight:600;margin:16px 0 6px}
  input{width:100%;height:44px;border:1px solid #c9cfdc;border-radius:8px;padding:0 12px;font-size:15px}
  button{width:100%;height:48px;margin-top:24px;border:0;border-radius:8px;background:#e8533f;color:#fff;font-size:16px;font-weight:600}
  .err{color:#c62828;font-size:14px;margin-top:12px} .link{display:block;margin-top:16px;color:#e8533f;font-size:14px}
  table{min-width:720px;border-collapse:collapse;background:#fff} td,th{border:1px solid #e3e6ef;padding:12px 16px;text-align:left}
`;

function page(title: string, body: string, opts: { lang?: boolean; script?: string } = {}) {
  return new Response(
    `<!doctype html><html${opts.lang === false ? "" : ' lang="en"'}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · FoodGo</title><style>${css}</style></head><body>
<header><b>FoodGo</b><a href="${BASE}">Home</a><a href="${BASE}/about">About</a><a href="${BASE}/pricing">Pricing</a><a href="${BASE}/login">Log in</a></header>
<main>${body}</main>${opts.script ? `<script>${opts.script}</script>` : ""}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

const loggedIn = (req: Request) => /(?:^|;\s*)foodgo_demo=1/.test(req.headers.get("cookie") ?? "");
const redirect = (to: string, cookie?: string) =>
  new Response(null, { status: 303, headers: { location: to, ...(cookie ? { "set-cookie": cookie } : {}) } });

export async function GET(req: Request, ctx: RouteContext<"/api/demo/web/[[...page]]">) {
  const { page: parts = [] } = await ctx.params;
  const url = new URL(req.url);
  switch (parts.join("/")) {
    case "":
      return page(
        "Home",
        `<h1>Food you love, delivered</h1><p class="sub">Order from 500+ restaurants near you.</p>
         <p><a class="link" href="${BASE}/login">Log in to order</a></p>`,
      );
    case "login": {
      const e = url.searchParams.get("error");
      return page(
        "Log in",
        `<div class="card"><h1>Welcome back</h1><p class="sub">Log in to continue</p>
         <form method="post" action="${BASE}/login">
           <label for="email">Email</label><input id="email" name="email" type="text" placeholder="you@example.com">
           <label for="password">Password</label><input id="password" name="password" type="password" placeholder="Your password">
           <button type="submit">Log in</button>
           ${e === "1" ? '<p class="err">Email or password is wrong.</p>' : ""}
         </form>
         <a class="link" href="${BASE}/forgot">Forgot password?</a></div>`,
      );
    }
    case "forgot":
      return page(
        "Forgot password",
        `<div class="card"><h1>Reset password</h1><p class="sub">We will email you a reset link.</p>
         <form method="post" action="${BASE}/forgot">
           <label for="femail">Email</label><input id="femail" name="email" type="email" required placeholder="you@example.com">
           <button type="submit">Send link</button>
         </form></div>`,
      );
    case "forgot/sent":
      return page("Check your email", `<div class="card"><h1>Check your email</h1><p class="sub">If the address is registered, a link is on its way.</p></div>`);
    case "about":
      return page(
        "About",
        `<h1>About FoodGo</h1><p class="sub">We started in 2024 in Noida.</p>
         <img src="${BASE}/static/team.png" alt="Our team" width="320" height="200">
         <img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='80'%3E%3Crect width='120' height='80' fill='%23e8533f'/%3E%3C/svg%3E" width="120">
         <p><a class="link" href="${BASE}/careers">Careers</a></p>`,
      );
    case "pricing":
      return page(
        "Pricing",
        `<h1>Delivery pricing</h1><table><tr><th>Distance</th><th>Fee</th><th>Free above</th><th>Peak hours</th></tr>
         <tr><td>0–3 km</td><td>₹20</td><td>₹199</td><td>+₹10</td></tr><tr><td>3–7 km</td><td>₹35</td><td>₹299</td><td>+₹15</td></tr></table>`,
        { lang: false },
      );
    case "dashboard":
      if (!loggedIn(req)) return redirect(`${BASE}/login`);
      return page(
        "Dashboard",
        `<h1>Your orders</h1><p class="sub">Recent orders appear here.</p><div id="orders">Loading…</div>
         <p><a class="link" href="${BASE}/shop">Shop</a> <a class="link" href="${BASE}/account">Account</a> <a class="link" href="${BASE}/cart">My cart</a> <a class="link" href="${BASE}/logout">Log out</a></p>`,
        {
          script: `fetch("${BASE}/orders-api").then(r => { if (!r.ok) throw new Error("Orders failed: " + r.status); return r.json(); })
            .catch(e => { console.error("Could not load orders", e.message); document.getElementById("orders").textContent = "Something went wrong"; });`,
        },
      );
    case "shop":
      if (!loggedIn(req)) return redirect(`${BASE}/login`);
      return page(
        "Shop",
        `<h1>Restaurants near you</h1><p class="sub">Pick a dish.</p>
         <p><a class="link" href="${BASE}/product/dosa">Masala Dosa · ₹149</a> <a class="link" href="${BASE}/product/biryani">Veg Biryani · ₹199</a></p>`,
      );
    case "product/dosa":
    case "product/biryani":
      if (!loggedIn(req)) return redirect(`${BASE}/login`);
      return page(
        parts[1] === "dosa" ? "Masala Dosa" : "Veg Biryani",
        `<h1>${parts[1] === "dosa" ? "Masala Dosa" : "Veg Biryani"}</h1><p class="sub">Freshly made · 30 min</p>
         <p><a class="link" href="${BASE}/cart">Go to cart</a></p>`,
      );
    case "cart": {
      if (!loggedIn(req)) return redirect(`${BASE}/login`);
      const c = url.searchParams.get("coupon");
      return page(
        "Cart",
        `<h1>Your cart</h1><p class="sub">Masala Dosa × 1 · ₹149</p>
         <div class="card"><form method="post" action="${BASE}/cart">
           <label for="coupon">Coupon code</label><input id="coupon" name="coupon" placeholder="e.g. SAVE20">
           <button type="submit">Apply coupon</button>
           ${c === "bad" ? '<p class="err">This coupon is not valid.</p>' : c === "ok" ? "<p>Coupon applied: −₹30</p>" : ""}
         </form></div>`,
      );
    }
    case "account":
      if (!loggedIn(req)) return redirect(`${BASE}/login`);
      return page("Account", `<h1>Account</h1><p class="sub">${DEMO_WEB_ACCOUNT.email}</p>`);
    case "orders-api":
      return new Response(JSON.stringify({ error: "db timeout" }), { status: 500, headers: { "content-type": "application/json" } });
    case "logout":
      return redirect(`${BASE}/login`, "foodgo_demo=; Path=/; Max-Age=0");
    default:
      return new Response("Not found", { status: 404 });
  }
}

export async function POST(req: Request, ctx: RouteContext<"/api/demo/web/[[...page]]">) {
  const { page: parts = [] } = await ctx.params;
  const form = await req.formData();
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  if (parts.join("/") === "login") {
    if (!email && !password) return redirect(`${BASE}/login`); // bug: no message for an empty form
    if (email === DEMO_WEB_ACCOUNT.email && password === DEMO_WEB_ACCOUNT.password) {
      return redirect(`${BASE}/dashboard`, "foodgo_demo=1; Path=/; HttpOnly; SameSite=Lax");
    }
    return redirect(`${BASE}/login?error=1`);
  }
  if (parts.join("/") === "forgot") return redirect(`${BASE}/forgot/sent`);
  if (parts.join("/") === "cart") {
    const coupon = String(form.get("coupon") ?? "").trim();
    if (!coupon) return redirect(`${BASE}/cart`); // bug: empty coupon, no message
    return redirect(`${BASE}/cart?coupon=${coupon.toUpperCase() === "SAVE20" ? "ok" : "bad"}`);
  }
  return new Response("Not found", { status: 404 });
}
