export const revalidate = false;

export function GET() {
  return Response.json({
    ok: false,
    mode: "static-preview",
  });
}
