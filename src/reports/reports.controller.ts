import { BadRequestException, Controller, ForbiddenException, Get, NotFoundException, Param, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import PDFDocument from 'pdfkit';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { AnalyticsService } from './analytics.service';

type Cell = string | number | boolean | null;
type Spec = { query: FirebaseFirestore.Query; fields: Record<string, string>; title: string; dateField?: string };
const computedReports = ['payment-methods', 'product-performance', 'inventory-value', 'cashier-sales', 'attendance-patterns', 'member-frequency'];

@ApiTags('Reports')
@ApiBearerAuth()
@Roles('administrator', 'receptionist', 'cashier')
@Controller('reports')
export class ReportsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get(':kind')
  async report(
    @Param('kind') kind: string, @CurrentStaff() actor: Staff, @Query('cursor') cursor?: string,
    @Query('from') from?: string, @Query('to') to?: string, @Query('status') status?: string, @Query('format') format?: string,
    @Res() response?: ServerResponse,
  ) {
    if (!response) throw new Error('Report response is unavailable');
    this.authorize(kind, actor);
    const recordRange = this.analytics.period(from, to, false);
    const summaryRange = this.analytics.period(from, to);
    if (format !== undefined && format !== 'csv' && format !== 'pdf') throw new BadRequestException('Invalid report format');
    const aggregate = kind === 'revenue' || kind === 'gross-profit';
    if (aggregate) {
      const scope = kind === 'gross-profit' || actor.role === 'cashier' ? 'sales' : actor.role === 'receptionist' ? 'memberships' : 'all';
      const summary = await this.analytics.finance(summaryRange, scope);
      const columns: Record<string, string> = kind === 'gross-profit'
        ? { productNetRevenueMinor: 'Net product revenue', netCostMinor: 'Cost of goods sold', grossProfitMinor: 'Gross profit' }
        : {
          membershipIncomeMinor: 'Membership income', netRegistrationIncomeMinor: 'Registration fees collected',
          productCollectedMinor: 'Product collections', salesDiscountMinor: 'Sales discounts',
          paymentRefundsMinor: 'Membership refunds', salesRefundsMinor: 'Product refunds', combinedCollectedMinor: 'Combined collections',
        };
      if (format) {
        const values = Object.fromEntries(Object.keys(columns).map((key) => [key, summary[key as keyof typeof summary]]));
        await this.export(response, format, kind, columns, (async function* () { yield values; })());
        return;
      }
      this.json(response, { success: true, data: { columns, rows: [summary], period: summaryRange } });
      return;
    }
    if (computedReports.includes(kind)) {
      const data = await this.computed(kind, summaryRange);
      if (format) {
        await this.export(response, format, kind, data.columns, (async function* () { yield* data.rows; })());
        return;
      }
      const offset = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > data.rows.length) throw new BadRequestException('Invalid aggregate report cursor');
      const limit = 30;
      const rows = data.rows.slice(offset, offset + limit);
      const hasMore = offset + limit < data.rows.length;
      this.json(response, { success: true, data: { ...data, rows, rowCount: data.rows.length },
        pagination: { limit, hasMore, nextCursor: hasMore ? String(offset + limit) : null } });
      return;
    }
    const spec = this.spec(kind, recordRange, status);
    if (format) {
      const output = this.stream(spec);
      await this.export(response, format, kind, spec.fields, output);
      return;
    }
    let query = spec.query;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length > 1000) throw new BadRequestException('Invalid report cursor');
      let anchor: unknown;
      try { anchor = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {
        throw new BadRequestException('Invalid report cursor');
      }
      if (!Array.isArray(anchor) || anchor.length !== (spec.dateField ? 2 : 1) || anchor.some((value) => typeof value !== 'string' || !value)) {
        throw new BadRequestException('Invalid report cursor');
      }
      query = query.startAfter(...anchor);
    }
    const limit = 30;
    const [snapshot, rowCount] = await Promise.all([query.limit(limit + 1).get(), this.analytics.count(spec.query)]);
    const docs = snapshot.docs.slice(0, limit);
    const hasMore = snapshot.size > limit;
    const last = docs.at(-1);
    const nextCursor = hasMore && last
      ? Buffer.from(JSON.stringify(spec.dateField ? [last.get(spec.dateField), last.id] : [last.id])).toString('base64url')
      : null;
    this.json(response, {
      success: true,
      data: { columns: spec.fields, rows: docs.map((doc) => this.row(doc, spec.fields)), rowCount },
      pagination: { limit, hasMore, nextCursor },
    });
  }

  private json(response: ServerResponse, body: object) {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'private, no-store');
    response.end(JSON.stringify(body));
  }

  private authorize(kind: string, actor: Staff) {
    if (![...computedReports, 'members', 'memberships', 'payments', 'attendance', 'inventory', 'sales', 'gross-profit', 'revenue', 'stock-movements', 'purchases', 'returns', 'product-expiry'].includes(kind)) {
      throw new NotFoundException('Report not found');
    }
    const stockReports = ['inventory', 'sales', 'gross-profit', 'stock-movements', 'purchases', 'returns', 'product-expiry', 'product-performance', 'inventory-value', 'cashier-sales'];
    if ((actor.role === 'cashier' && !stockReports.includes(kind) && kind !== 'revenue') ||
        (actor.role === 'receptionist' && stockReports.includes(kind))) throw new ForbiddenException('This report is unavailable to your role');
  }

  private async computed(kind: string, period: { from?: string; to?: string }): Promise<{ columns: Record<string, string>; rows: Record<string, Cell>[] }> {
    const groups = new Map<string, Record<string, Cell>>();
    const bounded = async (query: FirebaseFirestore.Query) => {
      const records = await query.limit(5001).get();
      if (records.size > 5000) throw new BadRequestException('Narrow the date range for this report');
      return records.docs;
    };
    if (kind === 'payment-methods') {
      const [payments, reversal] = await Promise.all([
        bounded(this.analytics.range('payments', 'paymentDate', period).select('method', 'amountMinor')),
        bounded(this.analytics.range('paymentAdjustments', 'adjustmentDate', period).select('method', 'amountMinor')),
      ]);
      for (const [rows, sign] of [[payments, 1], [reversal, -1]] as const) {
        for (const record of rows) {
          const method = String(record.get('method') ?? 'other');
          const value = groups.get(method) ?? { method, netMinor: 0, transactions: 0 };
          value.netMinor = Number(value.netMinor) + record.get('amountMinor') * sign;
          if (sign > 0) value.transactions = Number(value.transactions) + 1;
          groups.set(method, value);
        }
      }
      return { columns: { method: 'Method', transactions: 'Payments recorded', netMinor: 'Net amount collected' }, rows: [...groups.values()] };
    }
    if (kind === 'inventory-value') {
      const batches = await bounded(this.analytics.db.collection('productBatches').where('hasStock', '==', true).select('productId', 'productName', 'remaining', 'unitCostMinor'));
      for (const batch of batches) {
        const id = batch.get('productId');
        const row = groups.get(id) ?? { name: batch.get('productName'), quantity: 0, valueMinor: 0 };
        row.quantity = Number(row.quantity) + batch.get('remaining');
        row.valueMinor = Number(row.valueMinor) + batch.get('remaining') * batch.get('unitCostMinor');
        groups.set(id, row);
      }
      return { columns: { name: 'Product', quantity: 'On hand', valueMinor: 'Inventory cost value' },
        rows: [...groups.values()].sort((a, b) => Number(b.valueMinor) - Number(a.valueMinor)) };
    }
    if (kind === 'product-performance' || kind === 'cashier-sales') {
      const [sales, returns] = await Promise.all([
        bounded(this.analytics.range('sales', 'saleDate', period).select('items', 'createdBy', 'totalMinor')),
        bounded(this.analytics.range('saleReturns', 'returnDate', period).select('items')),
      ]);
      if (kind === 'cashier-sales') {
        for (const sale of sales) {
          const id = sale.get('createdBy');
          const row = groups.get(id) ?? { cashier: id, sales: 0, grossMinor: 0 };
          row.sales = Number(row.sales) + 1;
          row.grossMinor = Number(row.grossMinor) + sale.get('totalMinor');
          groups.set(id, row);
        }
        return { columns: { cashier: 'Cashier ID', sales: 'Completed checkouts', grossMinor: 'Gross collections' },
          rows: [...groups.values()].sort((a, b) => Number(b.grossMinor) - Number(a.grossMinor)) };
      }
      const products = await bounded(this.analytics.db.collection('products').where('isActive', '==', true).select('name'));
      for (const product of products) groups.set(product.id, { name: product.get('name'), sold: 0, returned: 0, netUnits: 0 });
      for (const [rows, field] of [[sales, 'sold'], [returns, 'returned']] as const) {
        for (const record of rows) for (const item of record.get('items') ?? []) {
          const row = groups.get(item.productId) ?? { name: item.name, sold: 0, returned: 0, netUnits: 0 };
          row[field] = Number(row[field]) + item.quantity;
          row.netUnits = Number(row.sold) - Number(row.returned);
          groups.set(item.productId, row);
        }
      }
      return { columns: { name: 'Product', sold: 'Units sold', returned: 'Units returned', netUnits: 'Net units' },
        rows: [...groups.values()].sort((a, b) => Number(b.netUnits) - Number(a.netUnits)) };
    }
    const attendance = await bounded(this.analytics.range('attendance', 'businessDate', period).select('memberId', 'memberName', 'checkInAt', 'durationMinutes'));
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: this.analytics.timeZone(), hour: '2-digit', hourCycle: 'h23' });
    for (const record of attendance) {
      const hourly = kind === 'attendance-patterns';
      const key = hourly ? `${time.format(record.get('checkInAt').toDate())}:00` : record.get('memberId');
      const row = groups.get(key) ?? { label: hourly ? key : record.get('memberName'), visits: 0, minutes: 0 };
      row.visits = Number(row.visits) + 1;
      row.minutes = Number(row.minutes) + (record.get('durationMinutes') ?? 0);
      groups.set(key, row);
    }
    return { columns: { label: kind === 'attendance-patterns' ? 'Check-in hour' : 'Member', visits: 'Visits', minutes: 'Session minutes' },
      rows: [...groups.values()].sort((a, b) => Number(b.visits) - Number(a.visits)) };
  }

  private spec(kind: string, period: { from?: string; to?: string }, status?: string): Spec {
    const definitions: Record<string, { collection: string; date?: string; fields: Record<string, string> }> = {
      members: { collection: 'members', date: 'registrationDate', fields: { reference: 'Member ID', firstName: 'First name', lastName: 'Last name', registrationDate: 'Registration date', isActive: 'Active' } },
      memberships: { collection: 'memberships', date: 'endDate', fields: { memberReference: 'Member ID', memberName: 'Member', planName: 'Plan', startDate: 'Start', endDate: 'Expires', totalMinor: 'Billed', paidMinor: 'Paid', isCancelled: 'Cancelled' } },
      payments: { collection: 'payments', date: 'paymentDate', fields: { receiptNumber: 'Receipt', memberName: 'Member', paymentDate: 'Date', method: 'Method', amountMinor: 'Received', adjustedMinor: 'Reversed', status: 'Status' } },
      attendance: { collection: 'attendance', date: 'businessDate', fields: { memberReference: 'Member ID', memberName: 'Member', businessDate: 'Date', durationMinutes: 'Session minutes', method: 'Method', isOpen: 'Checked in' } },
      inventory: { collection: 'products', fields: { reference: 'Product ID', name: 'Product', sku: 'SKU', quantity: 'Quantity', unitCostMinor: 'Unit cost', priceMinor: 'Selling price', isLowStock: 'Low stock' } },
      sales: { collection: 'sales', date: 'saleDate', fields: { invoiceNumber: 'Invoice', customerName: 'Customer', saleDate: 'Date', totalMinor: 'Total', refundedMinor: 'Refunded', paymentMethod: 'Method', status: 'Status', createdBy: 'Cashier ID' } },
      'stock-movements': { collection: 'stockMovements', date: 'businessDate', fields: { productName: 'Product', businessDate: 'Date', type: 'Movement', delta: 'Change', quantity: 'Stock after', reason: 'Reason' } },
      purchases: { collection: 'stockPurchases', date: 'purchaseDate', fields: { productName: 'Product', purchaseDate: 'Date', supplierId: 'Supplier ID', invoiceNumber: 'Invoice', quantity: 'Quantity', unitCostMinor: 'Unit cost' } },
      returns: { collection: 'saleReturns', date: 'returnDate', fields: { invoiceNumber: 'Invoice', returnDate: 'Date', type: 'Type', refundMinor: 'Refund', recoveredCostMinor: 'Recovered cost', reason: 'Reason' } },
      'product-expiry': { collection: 'productBatches', date: 'expiryDate', fields: { productName: 'Product', batchNumber: 'Batch', expiryDate: 'Expires', remaining: 'Remaining', unitCostMinor: 'Unit cost' } },
    };
    const definition = definitions[kind];
    if (!definition) throw new NotFoundException('Report not found');
    let query = definition.date ? this.analytics.range(definition.collection, definition.date, period) : this.analytics.db.collection(definition.collection);
    if (kind === 'members') {
      query = query.where('isDeleted', '==', false);
      if (status === 'active' || status === 'inactive') query = query.where('isActive', '==', status === 'active');
    }
    if (kind === 'inventory') {
      query = query.where('isActive', '==', true);
      if (status === 'low') query = query.where('isLowStock', '==', true);
      if (status === 'out') query = query.where('quantity', '==', 0);
    }
    if (kind === 'memberships' && status) {
      const today = this.analytics.today();
      query = query.where('isCancelled', '==', false);
      if (status === 'expired') query = query.where('endDate', '<=', today);
      if (status === 'expiring') query = query.where('endDate', '>', today).where('endDate', '<=', this.analytics.warningBoundary(today));
    }
    if (kind === 'product-expiry') query = query.where('hasStock', '==', true).where('expiryDate', '>', '');
    if (definition.date) query = query.orderBy(definition.date, 'desc');
    return { query: query.orderBy('__name__', 'desc'), fields: definition.fields, title: kind, dateField: definition.date };
  }

  private row(doc: FirebaseFirestore.QueryDocumentSnapshot, fields: Record<string, string>) {
    return Object.fromEntries(Object.keys(fields).map((key) => [key, doc.get(key) as Cell ?? null]));
  }

  private async *stream(spec: Spec) {
    const limit = 200;
    let query = spec.query;
    for (;;) {
      const snapshot = await query.limit(limit).get();
      for (const doc of snapshot.docs) yield this.row(doc, spec.fields);
      const last = snapshot.docs.at(-1);
      if (!last || snapshot.size < limit) return;
      query = spec.query.startAfter(last);
    }
  }

  private async export(
    response: ServerResponse, format: 'csv' | 'pdf', name: string, columns: Record<string, string>, rows: AsyncIterable<Record<string, Cell>>,
  ) {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Content-Disposition', `attachment; filename="fitcore-${name}.${format}"`);
    const fields = Object.entries(columns);
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    try {
      if (format === 'csv') {
        response.setHeader('Content-Type', 'text/csv; charset=utf-8');
        const line = (values: Cell[]) => values.map((value) => {
          const text = value == null ? '' : String(value);
          const safe = typeof value === 'string' && /^[=+@\-\t\r\n]/.test(text) ? "'" + text : text;
          return `"${safe.replaceAll('"', '""')}"`;
        }).join(',') + '\r\n';
        response.write('\uFEFF' + line(fields.map(([, label]) => label)));
        for await (const row of rows) {
          if (response.destroyed) break;
          if (!response.write(line(fields.map(([field]) => row[field])))) await once(response, 'drain', { signal: abort.signal });
        }
        response.end();
      } else {
        response.setHeader('Content-Type', 'application/pdf');
        const pdf = new PDFDocument({ size: 'A4', margin: 40 });
        pdf.pipe(response);
        pdf.fontSize(18).text(`FitCore ${name.replaceAll('-', ' ')} report`).moveDown();
        for await (const row of rows) {
          if (response.destroyed) break;
          for (const [key, label] of fields) pdf.fontSize(10).text(`${label}: ${row[key] ?? '—'}`);
          pdf.moveDown();
        }
        pdf.end();
        if (!response.writableFinished) await once(response, 'finish', { signal: abort.signal });
      }
    } catch {
      response.destroy();
    }
  }
}
