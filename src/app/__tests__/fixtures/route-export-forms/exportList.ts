async function GET(): Promise<Response> {
  return new Response(null, { status: 200 });
}
const PATCH = async (): Promise<Response> => new Response(null, { status: 200 });

export { GET, PATCH };
export { DELETE } from './handler';
