import { NextResponse } from 'next/server';

// Lightweight health check the connector pings every 10 seconds
// to detect internet connectivity. No auth required — just confirms the API is up.
export async function GET() {
  return NextResponse.json({ status: 'ok', time: new Date().toISOString() });
}
