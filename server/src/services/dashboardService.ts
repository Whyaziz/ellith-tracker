import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  orders,
  order_items,
  offline_orders,
  offline_order_items,
  product_categories,
} from '../db/schema.js';
import { getStockOverview } from './stockService.js';

export interface DashboardTimeframe {
  timeframe?: 'today' | '7d' | '30d' | 'month' | 'all';
  startDate?: string;
  endDate?: string;
}

export interface SalesTrendFilter {
  timeframe?: string;
  startDate?: string;
  endDate?: string;
}

// Helper normalisasi tanggal ke YYYY-MM-DD
function parseToYmd(dateStr: string | null | undefined): string {
  if (!dateStr) return '';
  // Format YYYY-MM-DD atau ISO
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    return dateStr.slice(0, 10);
  }
  // Format DD-MM-YYYY
  const parts = dateStr.split('-');
  if (parts.length === 3) {
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return '';
}

/**
 * Mengambil tren penjualan harian dengan filter rentang tanggal khusus untuk Line Chart
 */
export async function getSalesTrend(filter: SalesTrendFilter = {}) {
  const { timeframe } = filter;
  let { startDate, endDate } = filter;
  const now = new Date(new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date()));

  // Jika startDate/endDate kosong tapi ada timeframe
  if (!startDate && !endDate && timeframe && timeframe !== 'all') {
    if (timeframe === 'today') {
      startDate = now.toISOString().slice(0, 10);
      endDate = startDate;
    } else if (timeframe === '7d') {
      const d = new Date(now);
      d.setUTCDate(d.getUTCDate() - 6);
      startDate = d.toISOString().slice(0, 10);
      endDate = now.toISOString().slice(0, 10);
    } else if (timeframe === '30d') {
      const d = new Date(now);
      d.setUTCDate(d.getUTCDate() - 29);
      startDate = d.toISOString().slice(0, 10);
      endDate = now.toISOString().slice(0, 10);
    } else if (timeframe === 'month') {
      startDate = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
      endDate = now.toISOString().slice(0, 10);
    }
  }

  // Ambil hanya kolom yang dibutuhkan untuk line chart
  const onlineOrders = await db
    .select({
      id: orders.id,
      status: orders.status,
      ship_date: orders.ship_date,
      created_at: orders.created_at,
      qty_total: orders.qty_total,
    })
    .from(orders);

  const offlineOrdersList = await db
    .select({
      id: offline_orders.id,
      status: offline_orders.status,
      order_date: offline_orders.order_date,
      created_at: offline_orders.created_at,
    })
    .from(offline_orders);

  // Agregasi kuantitas item per pesanan via SQL GROUP BY (ringan & instan)
  const offlineQtyRows = await db
    .select({
      order_id: offline_order_items.offline_order_id,
      total_qty: sql<number>`coalesce(sum(${offline_order_items.qty}), 0)`,
    })
    .from(offline_order_items)
    .groupBy(offline_order_items.offline_order_id);

  const offlineQtyMap = new Map<number, number>();
  for (const it of offlineQtyRows) {
    offlineQtyMap.set(it.order_id, Number(it.total_qty || 0));
  }

  const onlineQtyRows = await db
    .select({
      order_id: order_items.order_id,
      total_qty: sql<number>`coalesce(sum(${order_items.qty}), 0)`,
    })
    .from(order_items)
    .groupBy(order_items.order_id);

  const onlineQtyMap = new Map<number, number>();
  for (const it of onlineQtyRows) {
    onlineQtyMap.set(it.order_id, Number(it.total_qty || 0));
  }

  const dailySalesMap = new Map<string, { total_orders: number; total_qty: number }>();

  // Agregasi dari Online Orders (kecuali dibatalkan)
  for (const o of onlineOrders) {
    if (o.status === 'dibatalkan') continue;
    const ymd = parseToYmd(o.ship_date) || parseToYmd(o.created_at);
    if (!ymd) continue;
    if (startDate && ymd < startDate) continue;
    if (endDate && ymd > endDate) continue;

    const current = dailySalesMap.get(ymd) || { total_orders: 0, total_qty: 0 };
    current.total_orders += 1;
    current.total_qty += onlineQtyMap.get(o.id) || o.qty_total || 1;
    dailySalesMap.set(ymd, current);
  }

  // Agregasi dari Offline Orders (kecuali dibatalkan)
  for (const off of offlineOrdersList) {
    if (off.status === 'dibatalkan') continue;
    const ymd = parseToYmd(off.order_date) || parseToYmd(off.created_at);
    if (!ymd) continue;
    if (startDate && ymd < startDate) continue;
    if (endDate && ymd > endDate) continue;

    const current = dailySalesMap.get(ymd) || { total_orders: 0, total_qty: 0 };
    current.total_orders += 1;
    current.total_qty += offlineQtyMap.get(off.id) || 1;
    dailySalesMap.set(ymd, current);
  }

  // Isi tanggal kosong di antara rentang tanggal (jika range <= 90 hari) agar grafik kontinyu
  if (startDate && endDate && startDate <= endDate) {
    const cur = new Date(startDate);
    const end = new Date(endDate);
    const diffDays = Math.round((end.getTime() - cur.getTime()) / (1000 * 3600 * 24));
    if (diffDays <= 90) {
      while (cur <= end) {
        const ymd = cur.toISOString().slice(0, 10);
        if (!dailySalesMap.has(ymd)) {
          dailySalesMap.set(ymd, { total_orders: 0, total_qty: 0 });
        }
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
    }
  }

  const sortedDates = Array.from(dailySalesMap.keys()).sort();
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'];

  const dataPoints = sortedDates.map((dateStr) => {
    const val = dailySalesMap.get(dateStr)!;
    const [y, m, d] = dateStr.split('-');
    const label = `${d} ${monthNames[parseInt(m, 10) - 1]}`;
    return {
      date: dateStr,
      label,
      total_orders: val.total_orders,
      total_qty: val.total_qty,
      count: val.total_orders,
      qty: val.total_qty,
    };
  });

  return {
    startDate,
    endDate,
    timeframe: timeframe || (startDate || endDate ? 'custom' : 'all'),
    dataPoints,
  };
}

export async function getDashboardData(
  timeframeOrOptions:
    | 'today'
    | '7d'
    | '30d'
    | 'month'
    | 'all'
    | { timeframe?: string; startDate?: string; endDate?: string } = '7d',
  startDateParam?: string,
  endDateParam?: string
) {
  let timeframe = '7d';
  let startDate: string | undefined = startDateParam;
  let endDate: string | undefined = endDateParam;

  if (typeof timeframeOrOptions === 'object') {
    timeframe = timeframeOrOptions.timeframe || '7d';
    startDate = timeframeOrOptions.startDate || startDate;
    endDate = timeframeOrOptions.endDate || endDate;
  } else if (typeof timeframeOrOptions === 'string') {
    timeframe = timeframeOrOptions;
  }

  // 1. Ambil Stock Overview per SKU (mengikuti cut-off stok untuk saldo gudang & kesehatan stok)
  const stockOverview = getStockOverview();
  const currentStockByProductId = new Map(stockOverview.map((s) => [s.product_id, s]));

  // 1b. Ambil rekap penjualan sepanjang waktu (tanpa cut-off) agar Produk Terlaris & Total Terjual
  // konsisten dengan kartu Total Pesanan & Telah Terkirim.
  const allTimeSalesOverview = getStockOverview({ cutoffDate: null });

  // --- STATS CARDS (via SQL Aggregate tanpa memuat seluruh baris data ke RAM) ---
  const [onlineStats] = await db
    .select({
      total: sql<number>`count(*)`,
      shipped: sql<number>`coalesce(sum(case when ${orders.status} in ('dikirim', 'selesai', 'selesai_kirim') then 1 else 0 end), 0)`,
      canceled: sql<number>`coalesce(sum(case when ${orders.status} = 'dibatalkan' then 1 else 0 end), 0)`,
    })
    .from(orders);

  const [offlineStats] = await db
    .select({
      total: sql<number>`count(*)`,
      shipped: sql<number>`coalesce(sum(case when ${offline_orders.status} in ('dikirim', 'selesai', 'selesai_kirim') then 1 else 0 end), 0)`,
      canceled: sql<number>`coalesce(sum(case when ${offline_orders.status} = 'dibatalkan' then 1 else 0 end), 0)`,
    })
    .from(offline_orders);

  const total_orders = Number(onlineStats?.total || 0) + Number(offlineStats?.total || 0);
  const total_shipped_orders = Number(onlineStats?.shipped || 0) + Number(offlineStats?.shipped || 0);
  const total_canceled_orders = Number(onlineStats?.canceled || 0) + Number(offlineStats?.canceled || 0);

  // Total item terjual aktif sepanjang waktu (tidak termasuk canceled)
  const total_items_sold = allTimeSalesOverview.reduce((sum, s) => sum + s.total_sold, 0);

  // Total stok tersedia di gudang
  const total_available_stock = stockOverview.reduce((sum, s) => sum + Math.max(0, s.available_stock), 0);

  // Indikasi status kesehatan stok
  const stockoutList = stockOverview.filter((s) => s.health_status === 'stockout');
  const understockList = stockOverview.filter((s) => s.health_status === 'understock');
  const overstockList = stockOverview.filter((s) => s.health_status === 'overstock');
  const normalList = stockOverview.filter((s) => s.health_status === 'normal');

  // --- LINE CHART PENJUALAN KHUSUS ---
  const salesChart = await getSalesTrend({ timeframe, startDate, endDate });

  // --- BAR CHART STOK PER KATEGORI ---
  const allCategories = await db.select().from(product_categories);
  const categoryStockMap = new Map<
    string,
    { total_in: number; available_stock: number; total_sold: number; sku_count: number; color: string }
  >();

  for (const cat of allCategories) {
    categoryStockMap.set(cat.name, {
      total_in: 0,
      available_stock: 0,
      total_sold: 0,
      sku_count: 0,
      color: '#4f46e5',
    });
  }
  categoryStockMap.set('Lainnya', {
    total_in: 0,
    available_stock: 0,
    total_sold: 0,
    sku_count: 0,
    color: '#64748b',
  });

  for (const s of stockOverview) {
    const catName = s.category_name || 'Lainnya';
    const entry = categoryStockMap.get(catName) || {
      total_in: 0,
      available_stock: 0,
      total_sold: 0,
      sku_count: 0,
      color: s.label_color || '#4f46e5',
    };
    entry.total_in += s.total_in;
    entry.available_stock += Math.max(0, s.available_stock);
    entry.total_sold += s.total_sold;
    entry.sku_count += 1;
    // Gunakan warna produk dari master produk untuk kategori
    if (s.label_color && s.label_color !== '#4f46e5') {
      entry.color = s.label_color;
    }
    categoryStockMap.set(catName, entry);
  }

  const categoryChartData = Array.from(categoryStockMap.entries())
    .map(([category_name, data]) => ({
      category_name,
      ...data,
    }))
    .filter((c) => c.sku_count > 0 || c.total_in > 0);

  // --- LIST BARANG PALING LAKU (TOP SELLING SKUS — SEPANJANG WAKTU) ---
  // Kirim seluruh produk yang memiliki penjualan aktif (online maupun offline) sepanjang waktu,
  // dengan sisa stok gudang tetap mengacu pada saldo stok aktif saat ini (stockOverview).
  const topSellingProducts = [...allTimeSalesOverview]
    .filter((s) => s.total_sold > 0 || (s.online_sold ?? 0) > 0 || (s.offline_sold ?? 0) > 0)
    .sort((a, b) => b.total_sold - a.total_sold || (b.online_sold ?? 0) - (a.online_sold ?? 0))
    .map((s) => {
      const current = currentStockByProductId.get(s.product_id);
      return {
        product_id: s.product_id,
        seller_sku: s.seller_sku,
        product_name: s.product_name,
        category_name: s.category_name,
        image_url: s.image_url,
        label_color: s.label_color,
        online_sold: s.online_sold ?? 0,
        offline_sold: s.offline_sold ?? 0,
        total_sold: s.total_sold,
        available_stock: current?.available_stock ?? s.available_stock,
        health_status: current?.health_status ?? s.health_status,
      };
    });

  return {
    cards: {
      total_orders,
      total_shipped_orders,
      total_canceled_orders,
      total_items_sold,
      total_available_stock,
      stockout_count: stockoutList.length,
      understock_count: understockList.length,
      overstock_count: overstockList.length,
      normal_count: normalList.length,
    },
    salesChart: {
      timeframe: salesChart.timeframe,
      startDate: salesChart.startDate,
      endDate: salesChart.endDate,
      dataPoints: salesChart.dataPoints,
    },
    categoryChart: categoryChartData,
    topSelling: topSellingProducts,
    stockHealth: {
      stockout: stockoutList,
      understock: understockList,
      overstock: overstockList,
      normal: normalList,
    },
  };
}
