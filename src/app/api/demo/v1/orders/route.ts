// Demo endpoint with a deliberate bug: an expired coupon crashes the handler (500 instead of 422).
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { cartId?: string; coupon?: string; payment?: string };
  if (!body.cartId || !body.payment) {
    return Response.json({ error: "cartId and payment are required" }, { status: 400 });
  }
  if (body.coupon === "OLD20") {
    return new Response(null, { status: 500 });
  }
  return Response.json({ orderId: `ord_${Math.floor(Math.random() * 90000) + 10000}`, status: "placed" }, { status: 201 });
}
