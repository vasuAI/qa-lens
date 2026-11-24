const CART_TOTAL = 349;
const COUPONS: Record<string, { discount: number; expired: boolean }> = {
  FLAT50: { discount: 50, expired: false },
  OLD20: { discount: 20, expired: true },
};

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { cartId?: string; coupon?: string };
  if (!body.cartId || !body.coupon) {
    return Response.json({ error: "cartId and coupon are required" }, { status: 400 });
  }
  const coupon = COUPONS[body.coupon.trim().toUpperCase()];
  if (!coupon || coupon.expired) {
    return Response.json({ error: "Coupon is invalid or expired", total: CART_TOTAL }, { status: 422 });
  }
  return Response.json({ total: CART_TOTAL - coupon.discount, saving: coupon.discount });
}
