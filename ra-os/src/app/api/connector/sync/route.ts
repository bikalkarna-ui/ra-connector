import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';

// Main ingestion endpoint the Windows Connector posts every event to.
// Auth is via X-API-Key + X-Store-ID headers (set once during connector setup),
// not the normal Supabase user session — the connector runs unattended on a back-office PC.

async function authenticate(sb: any, request: NextRequest) {
  const storeId = request.headers.get('X-Store-ID');
  const apiKey = request.headers.get('X-API-Key');
  if (!storeId || !apiKey) return null;

  const { data: store } = await sb.from('stores').select('id, name, connector_api_key').eq('id', storeId).maybeSingle();
  if (!store || store.connector_api_key !== apiKey) return null;
  return store;
}

const n = (v: any) => Number(v || 0);

export async function POST(request: NextRequest) {
  try {
    const sb = createClient();
    const store = await authenticate(sb, request);
    if (!store) return NextResponse.json({ error: 'Invalid store_id or API key' }, { status: 401 });

    const body = await request.json();
    const { event_type, data, timestamp, connector_version } = body;

    if (!event_type) return NextResponse.json({ error: 'Missing event_type' }, { status: 400 });

    switch (event_type) {
      case 'sale': {
        // Single POS transaction — fold into today's till_readings so the
        // Daily Reports page picks it up the same way an uploaded report would.
        const today = new Date(timestamp || Date.now()).toISOString().split('T')[0];
        await sb.from('till_readings').insert({
          store_id: store.id,
          reading_date: today,
          source: 'connector',
          raw_data: data,
        });
        break;
      }

      case 'sales_batch': {
        const today = new Date(timestamp || Date.now()).toISOString().split('T')[0];
        const rows = (Array.isArray(data) ? data : []).map((s: any) => ({
          store_id: store.id,
          reading_date: today,
          source: 'connector',
          raw_data: s,
        }));
        if (rows.length) await sb.from('till_readings').insert(rows);
        break;
      }

      case 'fuel_sale': {
        // Accumulate into today's daily_reports fuel fields
        const today = new Date(timestamp || Date.now()).toISOString().split('T')[0];
        const { data: existing } = await sb.from('daily_reports').select('*').eq('store_id', store.id).eq('report_date', today).maybeSingle();
        const grade = (data?.grade || '').toLowerCase();
        const gallons = n(data?.gallons);
        const total = n(data?.total);

        const update: Record<string, any> = { store_id: store.id, report_date: today };
        if (grade.includes('diesel')) {
          update.fuel_diesel_sales = n(existing?.fuel_diesel_sales) + total;
          update.fuel_diesel_gallons = n(existing?.fuel_diesel_gallons) + gallons;
        } else if (grade.includes('premium') || grade.includes('plus')) {
          update.fuel_premium_sales = n(existing?.fuel_premium_sales) + total;
          update.fuel_premium_gallons = n(existing?.fuel_premium_gallons) + gallons;
        } else if (grade.includes('mid') || grade.includes('super')) {
          update.fuel_midgrade_sales = n(existing?.fuel_midgrade_sales) + total;
          update.fuel_midgrade_gallons = n(existing?.fuel_midgrade_gallons) + gallons;
        } else {
          update.fuel_unleaded_sales = n(existing?.fuel_unleaded_sales) + total;
          update.fuel_unleaded_gallons = n(existing?.fuel_unleaded_gallons) + gallons;
        }
        update.fuel_sales = n(existing?.fuel_sales) + total;

        if (existing) await sb.from('daily_reports').update(update).eq('id', existing.id);
        else await sb.from('daily_reports').insert(update);
        break;
      }

      case 'daily_report': {
        // Connector read a Store Close style report directly from the POS DB/files —
        // merge it exactly like an AI-scanned report would.
        const reportDate = data?.date ? new Date(data.date).toISOString().split('T')[0] : new Date().toISOString().split('T')[0];
        const { data: existing } = await sb.from('daily_reports').select('*').eq('store_id', store.id).eq('report_date', reportDate).maybeSingle();

        const payload: Record<string, any> = {
          store_id: store.id,
          report_date: reportDate,
          status: 'in_progress',
          gross_sales: n(data?.grossSales) || n(existing?.gross_sales),
          fuel_sales: n(data?.fuelSales) || n(existing?.fuel_sales),
          inside_sales: n(data?.insideSales) || n(existing?.inside_sales),
          cash_sales: n(data?.cash) || n(existing?.cash_sales),
          credit_sales: n(data?.credit) || n(existing?.credit_sales),
          debit_sales: n(data?.debit) || n(existing?.debit_sales),
          ebt_sales: n(data?.ebt) || n(existing?.ebt_sales),
          safe_drops: n(data?.safeDrops) || n(existing?.safe_drops),
          paid_outs: n(data?.paidOuts) || n(existing?.paid_outs),
          lottery_sales: n(data?.lotterySales) || n(existing?.lottery_sales),
          lottery_payouts: n(data?.lotteryPayouts) || n(existing?.lottery_payouts),
          taxes: n(data?.taxes) || n(existing?.taxes),
          drawer_difference: n(data?.shortOver) || n(existing?.drawer_difference),
          ai_notes: `Synced automatically from ${data?.registerId ? 'register ' + data.registerId : 'POS connector'}`,
          updated_at: new Date().toISOString(),
        };

        if (existing) await sb.from('daily_reports').update(payload).eq('id', existing.id);
        else await sb.from('daily_reports').insert(payload);
        break;
      }

      case 'inventory_update': {
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (!item?.upc && !item?.name) continue;
          const { data: existing } = await sb.from('products')
            .select('id, quantity')
            .eq('store_id', store.id)
            .eq('barcode', item.upc || '')
            .maybeSingle();

          const payload = {
            store_id: store.id,
            name: item.name || 'Unknown product',
            barcode: item.upc || null,
            sku: item.sku || null,
            department: item.department || null,
            vendor_company: item.vendor || null,
            unit_cost: n(item.cost),
            unit_price: n(item.retailPrice),
            quantity: Math.round(n(item.quantity)),
            min_quantity: Math.round(n(item.minQuantity)) || 5,
            is_active: true,
          };

          if (existing) {
            await sb.from('products').update(payload).eq('id', existing.id);
            if (existing.quantity !== payload.quantity) {
              await sb.from('inventory_movements').insert({
                store_id: store.id,
                product_id: existing.id,
                product_name: payload.name,
                type: 'sync',
                quantity: payload.quantity - existing.quantity,
                quantity_before: existing.quantity,
                quantity_after: payload.quantity,
                reference_type: 'connector',
                reference_label: 'POS connector sync',
              });
            }
          } else {
            await sb.from('products').insert(payload);
          }
        }
        break;
      }

      case 'invoice': {
        await sb.from('invoices').insert({
          store_id: store.id,
          vendor_name: data?.vendorName || 'Unknown vendor',
          invoice_number: data?.invoiceNumber || null,
          total_amount: n(data?.total),
          status: 'NEEDS_REVIEW',
          source: 'connector',
        });
        break;
      }

      case 'purchase': {
        await sb.from('purchase_orders').insert({
          store_id: store.id,
          vendor_name: data?.vendorName || 'Unknown vendor',
          status: data?.status || 'ordered',
          total: n(data?.total),
          notes: `PO #${data?.purchaseOrderNumber || ''} synced from connector`,
        });
        break;
      }

      case 'clock_in':
      case 'clock_out': {
        if (event_type === 'clock_in') {
          await sb.from('time_clock').insert({
            store_id: store.id,
            employee_id: data?.employeeId,
            employee_name: data?.name || 'Unknown',
            clock_in: timestamp || new Date().toISOString(),
          });
        } else {
          const { data: open } = await sb.from('time_clock')
            .select('id, clock_in')
            .eq('store_id', store.id)
            .eq('employee_id', data?.employeeId)
            .is('clock_out', null)
            .maybeSingle();
          if (open) {
            const clockOut = timestamp || new Date().toISOString();
            const hours = (new Date(clockOut).getTime() - new Date(open.clock_in).getTime()) / 3600000;
            await sb.from('time_clock').update({ clock_out: clockOut, hours_worked: Math.round(hours * 100) / 100 }).eq('id', open.id);
          }
        }
        break;
      }

      case 'safe_drop': {
        const today = new Date(timestamp || Date.now()).toISOString().split('T')[0];
        const { data: existing } = await sb.from('daily_reports').select('id, safe_drops').eq('store_id', store.id).eq('report_date', today).maybeSingle();
        const amount = n(data?.amount);
        if (existing) {
          await sb.from('daily_reports').update({ safe_drops: n(existing.safe_drops) + amount }).eq('id', existing.id);
        } else {
          await sb.from('daily_reports').insert({ store_id: store.id, report_date: today, safe_drops: amount });
        }
        break;
      }

      default:
        // Unknown event types are accepted but ignored — keeps future connector
        // versions forward-compatible without breaking sync.
        break;
    }

    return NextResponse.json({ success: true, received: event_type });
  } catch (err: any) {
    console.error('connector/sync error:', err);
    return NextResponse.json({ error: err.message || 'Server error' }, { status: 500 });
  }
}
