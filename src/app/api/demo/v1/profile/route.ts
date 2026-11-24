// Demo endpoint with a deliberate bug: phone length is not validated (accepts 9 digits).
export async function PATCH(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { phone?: string };
  if (!body.phone || !/^[0-9]+$/.test(body.phone)) {
    return Response.json({ error: "Phone must contain digits only" }, { status: 400 });
  }
  return Response.json({ phone: body.phone });
}
