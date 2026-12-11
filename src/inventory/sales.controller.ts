import { BadRequestException, Body, ConflictException, Controller, Get, Headers, Inject, NotFoundException, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FieldValue, type DocumentReference, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import PDFDocument from 'pdfkit';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { stockId } from './inventory.dto';
import { CancelSaleDto, CompleteSaleDto, ReturnSaleDto } from './sales.dto';
import { Allocation, StockService } from './stock.service';
import { GymSettingsService } from '../settings/gym-settings.service';

type Line = {
  productId: string; name: string; sku: string; quantity: number; unitPriceMinor: number; subtotalMinor: number;
  discountMinor: number; taxMinor: number; totalMinor: number; costMinor: number; allocations: Allocation[];
};
const hash = (input: string) => createHash('sha256').update(input).digest('hex');
const prorate = (total: number, part: number, whole: number) =>
  Number((BigInt(total) * BigInt(part) + BigInt(whole) / 2n) / BigInt(whole));

@ApiTags('Sales')
@ApiBearerAuth()
@Roles('administrator', 'cashier')
@Controller('sales')
export class SalesController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly stock: StockService, private readonly gym: GymSettingsService) {}
  private get db() { return this.firebase.db; }
  private get collection() { return this.db.collection('sales'); }

  private ref(id: string) {
    if (typeof id !== 'string' || !stockId.test(id)) throw new NotFoundException('Sale not found');
    return this.collection.doc(id);
  }

  private key(actor: Staff, key: string | undefined) {
    if (!key || !/^[\w-]{12,128}$/.test(key)) throw new BadRequestException('A valid Idempotency-Key header is required');
    return this.db.collection('idempotencyRecords').doc(hash(`sales:${actor.uid}:${key}`));
  }

  private async retry(transaction: Transaction, reference: DocumentReference, signature: string) {
    const row = await transaction.get(reference);
    if (!row.exists) return undefined;
    if (row.get('signature') !== signature) throw new ConflictException('This idempotency key was used with different sale details');
    return String(row.get('saleId'));
  }

  @Get('config')
  async settings() {
    const settings = await this.db.doc('settings/gym').get();
    return { success: true, data: {
      currency: settings.get('currency') ?? this.gym.defaults().currency,
      taxBasisPoints: settings.get('taxEnabled') === true ? settings.get('taxBasisPoints') ?? 0 : 0,
    } };
  }

  @Get('customers')
  async customer(@Query('reference') reference: string) {
    if (typeof reference !== 'string' || !/^GYM-M\d+$/i.test(reference)) throw new BadRequestException('Enter a valid member ID');
    const { docs } = await this.db.collection('members').where('normalizedReference', '==', reference.toLowerCase()).limit(1).get();
    const member = docs[0];
    if (!member?.get('isActive') || member.get('isDeleted')) throw new NotFoundException('Active member not found');
    return { success: true, data: { id: member.id, name: `${member.get('firstName')} ${member.get('lastName')}`, reference: member.get('reference') } };
  }

  @Get()
  async list(@Query('cursor') cursor?: string, @Query('invoice') invoice?: string, @Query('from') from?: string, @Query('to') to?: string) {
    if (invoice !== undefined && (typeof invoice !== 'string' || !/^[A-Z][A-Z0-9-]{1,20}-\d+$/i.test(invoice))) {
      throw new BadRequestException('Enter a valid invoice number');
    }
    if (from !== undefined) parseLocalDate(from);
    if (to !== undefined) parseLocalDate(to);
    if (from && to && from > to) throw new BadRequestException('The end date must follow the start date');
    let query: FirebaseFirestore.Query = this.collection;
    if (invoice) query = query.where('invoiceNumber', '==', invoice.toUpperCase());
    if (from) query = query.where('saleDate', '>=', from);
    if (to) query = query.where('saleDate', '<=', to);
    query = query.orderBy('saleDate', 'desc').orderBy('createdAt', 'desc');
    if (cursor !== undefined) {
      const anchor = await this.ref(cursor).get();
      if (!anchor.exists) throw new BadRequestException('Invalid sale cursor');
      query = query.startAfter(anchor);
    }
    const limit = 20;
    const { docs } = await query.limit(limit + 1).get();
    const rows = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return { success: true, data: rows.map((doc) => ({ ...doc.data(), id: doc.id })),
      pagination: { limit, hasMore, nextCursor: hasMore ? rows.at(-1)?.id : null } };
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    const sale = await this.ref(id).get();
    if (!sale.exists) throw new NotFoundException('Sale not found');
    return { success: true, data: { ...sale.data(), id } };
  }

  @Post()
  async complete(@Body() input: CompleteSaleDto, @CurrentStaff() actor: Staff, @Headers('idempotency-key') key?: string) {
    const idempotency = this.key(actor, key);
    const sale = this.collection.doc();
    const counter = this.db.doc('counters/invoices');
    const taxSettings = this.db.doc('settings/gym');
    const lines = [...input.items].sort((a, b) => a.productId.localeCompare(b.productId));
    const signature = hash(JSON.stringify(['complete', input.memberId ?? null, input.discountMinor, input.receivedMinor, input.paymentMethod,
      lines.map(({ productId, quantity }) => [productId, quantity])]));
    const id = await this.db.runTransaction(async (transaction) => {
      const prior = await this.retry(transaction, idempotency, signature);
      if (prior) return prior;
      const memberRef = input.memberId ? this.db.collection('members').doc(input.memberId) : undefined;
      const [sequence, options, ...products] = await transaction.getAll(counter, taxSettings, ...lines.map(({ productId }) => this.stock.product(productId)));
      const member = memberRef ? (await transaction.get(memberRef)).data() : undefined;
      if (memberRef && (!member?.isActive || member.isDeleted)) throw new ConflictException('Select an active member');
      const batches = await Promise.all(lines.map(({ productId }) => this.stock.openBatches(transaction, productId, true)));
      const prepared = lines.map(({ productId, quantity }, index) => {
        const product = products[index].data();
        if (!product?.isActive) throw new ConflictException('A product is inactive or unavailable');
        if (product.quantity < quantity) throw new ConflictException(`Insufficient stock for ${product.name}`);
        const allocations = this.stock.allocate(batches[index], quantity);
        const subtotalMinor = product.priceMinor * quantity;
        const costMinor = allocations.reduce((sum, batch) => sum + batch.costMinor * batch.quantity, 0);
        return { productId, name: product.name, sku: product.sku, quantity, unitPriceMinor: product.priceMinor, subtotalMinor, allocations, costMinor };
      });
      const subtotalMinor = prepared.reduce((sum, row) => sum + row.subtotalMinor, 0);
      const costMinor = prepared.reduce((sum, row) => sum + row.costMinor, 0);
      if (prepared.reduce((sum, row) => sum + row.allocations.length, 0) > 250) throw new ConflictException('Divide this sale into smaller batch allocations');
      if (subtotalMinor > 200_000_000 || input.discountMinor > subtotalMinor) throw new BadRequestException('The discount or sale amount is out of range');
      const taxBps = options.get('taxEnabled') === true ? Number(options.get('taxBasisPoints') ?? 0) : 0;
      if (!Number.isInteger(taxBps) || taxBps < 0 || taxBps > 10_000) throw new ConflictException('Configure a valid sales tax rate');
      const taxable = subtotalMinor - input.discountMinor;
      const taxMinor = Math.round(taxable * taxBps / 10_000);
      const totalMinor = taxable + taxMinor;
      if (input.receivedMinor < totalMinor) throw new BadRequestException('Amount received is less than the sale total');
      if (input.paymentMethod !== 'cash' && input.receivedMinor !== totalMinor) throw new BadRequestException('Non-cash payments must equal the sale total');
      let grossSoFar = 0;
      let discountSoFar = 0;
      let taxSoFar = 0;
      const itemSnapshots: Line[] = prepared.map((row) => {
        grossSoFar += row.subtotalMinor;
        const cumulativeDiscount = prorate(input.discountMinor, grossSoFar, subtotalMinor);
        const cumulativeTax = Math.round((grossSoFar - cumulativeDiscount) * taxBps / 10_000);
        const discount = cumulativeDiscount - discountSoFar;
        const tax = cumulativeTax - taxSoFar;
        discountSoFar = cumulativeDiscount;
        taxSoFar = cumulativeTax;
        return { ...row, discountMinor: discount, taxMinor: tax, totalMinor: row.subtotalMinor - discount + tax };
      });
      const next = (sequence.get('value') ?? 0) + 1;
      const invoiceNumber = `${options.get('invoicePrefix') ?? 'GYM-INV-'}${String(next).padStart(6, '0')}`;
      const currency = options.get('currency') ?? this.gym.defaults().currency;
      const stamp = FieldValue.serverTimestamp();
      const saleDate = this.stock.today();
      transaction.set(counter, { value: next });
      transaction.create(sale, {
        invoiceNumber, memberId: input.memberId ?? null, customerName: member ? `${member.firstName} ${member.lastName}` : 'Walk-in customer',
        items: itemSnapshots, subtotalMinor, discountMinor: input.discountMinor, taxMinor, totalMinor, costMinor,
        grossProfitMinor: taxable - costMinor, receivedMinor: input.receivedMinor, changeMinor: input.receivedMinor - totalMinor,
        paymentMethod: input.paymentMethod, status: 'completed', refundedMinor: 0, returnedQuantities: {}, currency,
        saleDate, createdAt: stamp, updatedAt: stamp, createdBy: actor.uid,
      });
      transaction.create(sale.collection('payments').doc('original'), {
        amountMinor: totalMinor, method: input.paymentMethod, currency, recordedBy: actor.uid, createdAt: stamp,
      });
      for (const [index, item] of itemSnapshots.entries()) {
        const product = products[index];
        this.stock.useBatches(transaction, batches[index], item.allocations);
        this.stock.changeProduct(transaction, product.ref, product.data()!, {
          delta: -item.quantity, previous: product.get('quantity'), type: 'saleDeduction',
          reason: invoiceNumber, relatedId: sale.id, allocations: item.allocations,
        }, actor);
      }
      transaction.create(idempotency, { signature, saleId: sale.id, createdAt: stamp });
      this.audit(transaction, actor, sale.id, 'completeSale', { invoiceNumber, totalMinor });
      return sale.id;
    });
    return this.get(id);
  }

  @Post(':id/return')
  @Roles('administrator', 'cashier')
  returnItems(@Param('id') id: string, @Body() input: ReturnSaleDto, @CurrentStaff() actor: Staff, @Headers('idempotency-key') key?: string) {
    return this.reverse(id, input.reason, actor, key, input.items);
  }

  @Post(':id/cancel')
  @Roles('administrator')
  cancel(@Param('id') id: string, @Body() input: CancelSaleDto, @CurrentStaff() actor: Staff, @Headers('idempotency-key') key?: string) {
    return this.reverse(id, input.reason, actor, key);
  }

  private async reverse(id: string, reason: string, actor: Staff, key?: string, requested?: ReturnSaleDto['items']) {
    const sale = this.ref(id);
    const idempotency = this.key(actor, key);
    const adjustment = this.db.collection('saleReturns').doc();
    const signature = hash(JSON.stringify([
      requested ? 'return' : 'cancel', id, reason.trim(),
      requested?.map(({ productId, quantity, restock }) => [productId, quantity, restock]).sort(),
    ]));
    await this.db.runTransaction(async (transaction) => {
      if (await this.retry(transaction, idempotency, signature)) return;
      const row = (await transaction.get(sale)).data();
      if (!row) throw new NotFoundException('Sale not found');
      if (['cancelled', 'returned'].includes(row.status)) throw new ConflictException('This sale is already fully reversed');
      const items = row.items as Line[];
      const returned: Record<string, number> = { ...row.returnedQuantities };
      const selection = requested ?? items.flatMap(({ productId, quantity }) =>
        quantity > (returned[productId] ?? 0) ? [{ productId, quantity: quantity - (returned[productId] ?? 0), restock: true }] : []);
      if (!selection.length) throw new ConflictException('Nothing remains to return');
      const products = await transaction.getAll(...selection.map(({ productId }) => this.stock.product(productId)));
      let refundMinor = 0;
      let recoveredCostMinor = 0;
      let refundedNetMinor = 0;
      const prepared = selection.map((request, index) => {
        const item = items.find(({ productId }) => productId === request.productId);
        const before = returned[request.productId] ?? 0;
        const next = before + request.quantity;
        if (!item || next > item.quantity) throw new ConflictException('Return exceeds the original quantity');
        const refund = Math.round(item.totalMinor * next / item.quantity) - Math.round(item.totalMinor * before / item.quantity);
        const net = item.subtotalMinor - item.discountMinor;
        refundedNetMinor += Math.round(net * next / item.quantity) - Math.round(net * before / item.quantity);
        let seen = 0;
        const allocations = item.allocations.flatMap((allocation) => {
          const start = seen;
          seen += allocation.quantity;
          const quantity = Math.max(0, Math.min(seen, next) - Math.max(start, before));
          return quantity ? [{ ...allocation, quantity }] : [];
        });
        returned[item.productId] = next;
        refundMinor += refund;
        return { ...request, product: products[index], item, allocations, refund };
      });
      const ids = [...new Set(prepared.flatMap(({ restock, allocations }) => restock ? allocations.map(({ batchId }) => batchId) : []))];
      const batchRows = ids.length ? await transaction.getAll(...ids.map((batchId) => this.db.collection('productBatches').doc(batchId))) : [];
      const byId = new Map(batchRows.map((batch) => [batch.id, batch]));
      const stamp = FieldValue.serverTimestamp();
      const returnedLines = prepared.map(({ productId, quantity, restock, product, item, allocations, refund }) => {
        const restocked: Allocation[] = [];
        if (restock) for (const allocation of allocations) {
          const batch = byId.get(allocation.batchId);
          if (!this.canRestock(batch, product, productId)) {
            if (requested) throw new ConflictException(`The original batch is ineligible for restocking. Mark ${item.name} for disposal.`);
            continue;
          }
          const remaining = batch!.get('remaining') + allocation.quantity;
          if (remaining > batch!.get('quantity')) throw new ConflictException('Restock exceeds the original batch size');
          transaction.update(batch!.ref, { remaining, hasStock: true, updatedAt: stamp });
          restocked.push(allocation);
          recoveredCostMinor += allocation.quantity * allocation.costMinor;
        }
        const restockedQuantity = restocked.reduce((sum, allocation) => sum + allocation.quantity, 0);
        if (restockedQuantity) this.stock.changeProduct(transaction, product.ref, product.data()!, {
          delta: restockedQuantity, previous: product.get('quantity'), type: 'customerReturn',
          reason: reason.trim(), relatedId: adjustment.id, allocations: restocked,
        }, actor);
        return { productId, name: item.name, quantity, restockedQuantity, refundMinor: refund, allocations };
      });
      const status = !requested ? 'cancelled' : items.every((item) => returned[item.productId] === item.quantity) ? 'returned' : 'partiallyReturned';
      transaction.create(adjustment, {
        saleId: id, invoiceNumber: row.invoiceNumber, items: returnedLines, reason: reason.trim(), type: requested ? 'return' : 'cancel',
        refundMinor, refundedNetMinor, recoveredCostMinor, currency: row.currency, createdAt: stamp, createdBy: actor.uid, returnDate: this.stock.today(),
      });
      transaction.update(sale, { status, returnedQuantities: returned, refundedMinor: row.refundedMinor + refundMinor, updatedAt: stamp, updatedBy: actor.uid });
      transaction.create(idempotency, { signature, saleId: id, returnId: adjustment.id, createdAt: stamp });
      this.audit(transaction, actor, id, requested ? 'returnSale' : 'cancelSale', { returnId: adjustment.id, refundMinor });
    });
    return this.get(id);
  }

  private canRestock(batch: DocumentSnapshot | undefined, product: DocumentSnapshot, productId: string) {
    return batch?.exists && product.exists && batch.get('productId') === productId && batch.get('expirySort') > this.stock.today()
      && Boolean(product.get('trackExpiry')) === Boolean(batch.get('expiryDate'));
  }

  private audit(transaction: Transaction, actor: Staff, id: string, action: string, changes: object) {
    transaction.create(this.db.collection('auditLogs').doc(), {
      userId: actor.uid, action, entityType: 'sale', entityId: id, timestamp: FieldValue.serverTimestamp(), changes,
    });
  }

  @Get(':id/invoice')
  async invoice(@Param('id') id: string, @Query('layout') layout: string | undefined, @Res() response: ServerResponse) {
    if (layout !== undefined && !['a4', 'thermal'].includes(layout)) throw new BadRequestException('Invalid invoice layout');
    const doc = await this.ref(id).get();
    const sale = doc.data();
    if (!sale) throw new NotFoundException('Sale not found');
    const format = new Intl.NumberFormat('en', { style: 'currency', currency: sale.currency });
    const scale = 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2);
    const money = (value: number) => format.format(value / scale);
    const thermal = (layout ?? this.gym.get('receiptLayout', 'a4')) === 'thermal';
    const pdf = new PDFDocument({ size: thermal ? [226.77, 500] : 'A4', margin: thermal ? 13 : 44 });
    const logo = await this.gym.logo();
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader('Content-Disposition', `inline; filename="${sale.invoiceNumber}.pdf"`);
    response.setHeader('Cache-Control', 'private, no-store');
    pdf.pipe(response);
    if (logo) {
      try { pdf.image(logo, { fit: [44, 44] }).moveDown(); } catch { /* Continue if the stored logo cannot be decoded. */ }
    }
    pdf.fontSize(18).text(this.gym.get('gymName', 'FitCore')).moveDown(0.5);
    for (const field of ['address', 'phone', 'email']) {
      const value = this.gym.get(field, '');
      if (value) pdf.fontSize(9).text(value);
    }
    pdf.fontSize(12).text(`Invoice ${sale.invoiceNumber}`).text(`${sale.saleDate} · ${sale.customerName}`).moveDown();
    for (const line of sale.items as Line[]) pdf.fontSize(10).text(`${line.quantity} × ${line.name}    ${money(line.totalMinor)}`);
    pdf.moveDown().text(`Subtotal: ${money(sale.subtotalMinor)}`).text(`Discount: ${money(sale.discountMinor)}`)
      .text(`Tax: ${money(sale.taxMinor)}`).text(`Total: ${money(sale.totalMinor)}`).text(`Received: ${money(sale.receivedMinor)}`)
      .text(`Change: ${money(sale.changeMinor)}`).text(`Refunded: ${money(sale.refundedMinor)}`).text(`Status: ${sale.status}`);
    for (const field of ['receiptFooter', 'receiptTerms']) {
      const value = this.gym.get(field, '');
      if (value) pdf.moveDown().fontSize(8).text(value);
    }
    pdf.end();
  }
}
