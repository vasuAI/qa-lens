import { demoSpec } from "@/lib/demo-spec";

export async function GET() {
  return Response.json(demoSpec);
}
