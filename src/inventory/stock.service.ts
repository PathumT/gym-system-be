import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AggregateField, FieldValue, type DocumentData, type DocumentReference, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { Staff } from '../auth/auth';
import { gymDate, parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { StockInDto, StockOutDto } from './inventory.dto';
import { GymSettingsService } from '../settings/gym-settings.service';

const MAX_STOCK = 1_000_000;
const MAX_OPEN_BATCHES = 150;

export type Allocation = { batchId: string; quantity: number; costMinor: number };
type Movement = { delta: number; type: string; previous: number; reason: string; relatedId: string; allocations: Allocation[] };

@Injectable()
export class StockService {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}
  private get db() { return this.firebase.db; }
  private get batches() { return this.db.collection('productBatches'); }
  today() { return gymDate(this.settings.get('timeZone', this.settings.defaults().timeZone)); }
  product(id: string) { return this.db.collection('products').doc(id); }

  async sellableQuantity(productId: string) {
    const aggregate = await this.batches.where('productId', '==', productId).where('hasStock', '==', true)
      .where('expirySort', '>', this.today()).aggregate({ quantity: AggregateField.sum('remaining') }).get();
    return aggregate.data().quantity;
  }

  async openBatches(transaction: Transaction, productId: string, forSale: boolean) {
    let query = this.batches.where('productId', '==', productId).where('hasStock', '==', true);
    if (forSale) query = query.where('expirySort', '>', this.today());
    return (await transaction.get(query.orderBy('expirySort').orderBy('purchaseDate').limit(MAX_OPEN_BATCHES))).docs;
  }

  allocate(rows: QueryDocumentSnapshot[], quantity: number) {
    let remaining = quantity;
    const allocations: Allocation[] = [];
    for (const row of rows) {
      const allocated = Math.min(remaining, row.get('remaining') as number);
      if (allocated > 0) allocations.push({ batchId: row.id, quantity: allocated, costMinor: row.get('unitCostMinor') });
      remaining -= allocated;
      if (remaining === 0) break;
    }
    if (remaining > 0) throw new ConflictException('Insufficient eligible stock');
    return allocations;
  }

  useBatches(transaction: Transaction, rows: QueryDocumentSnapshot[], allocations: Allocation[]) {
    const remaining = new Map(rows.map((row) => [row.id, row.get('remaining') as number]));
    for (const allocation of allocations) {
      const quantity = (remaining.get(allocation.batchId) ?? 0) - allocation.quantity;
      if (quantity < 0) throw new ConflictException('Insufficient stock in the selected batch');
      transaction.update(this.batches.doc(allocation.batchId), {
        remaining: quantity, hasStock: quantity > 0, updatedAt: FieldValue.serverTimestamp(),
      });
    }
  }

  changeProduct(transaction: Transaction, ref: DocumentReference, product: DocumentData, movement: Movement, actor: Staff) {
    const quantity = movement.previous + movement.delta;
    if (quantity < 0 || quantity > MAX_STOCK) throw new ConflictException('Stock quantity would be outside its allowed range');
    const stamp = FieldValue.serverTimestamp();
    transaction.update(ref, { quantity, isLowStock: quantity <= product.minimumStock, updatedAt: stamp, updatedBy: actor.uid });
    const history = this.db.collection('stockMovements').doc();
    transaction.create(history, {
      productId: ref.id, productName: product.name, ...movement, quantity, createdAt: stamp, performedBy: actor.uid,
      businessDate: this.today(),
    });
    transaction.create(this.db.collection('auditLogs').doc(), {
      userId: actor.uid, action: 'changeStock', entityType: 'product', entityId: ref.id, timestamp: stamp,
      changes: { delta: movement.delta, movementId: history.id, type: movement.type },
    });
    return quantity;
  }

  async receive(input: StockInDto, actor: Staff) {
    const today = this.today();
    parseLocalDate(input.purchaseDate);
    if (input.manufacturedDate) parseLocalDate(input.manufacturedDate);
    if (input.expiryDate) parseLocalDate(input.expiryDate);
    if (input.purchaseDate > today || (input.manufacturedDate && input.manufacturedDate > input.purchaseDate)) {
      throw new BadRequestException('Purchase or manufacturing dates are invalid');
    }
    if (input.expiryDate && input.expiryDate <= today) throw new BadRequestException('Stock receipt requires an unexpired batch');
    if (input.type === 'stockPurchase' && !input.supplierId) throw new BadRequestException('Select the supplier for a purchase');
    const product = this.product(input.productId);
    const batch = this.batches.doc();
    const purchase = this.db.collection('stockPurchases').doc();
    const quantity = await this.db.runTransaction(async (transaction) => {
      const details = (await transaction.get(product)).data();
      if (!details || !details.isActive) throw new NotFoundException('Active product not found');
      if (details.trackExpiry && (!input.expiryDate || !input.batchNumber?.trim())) {
        throw new BadRequestException('This product requires a batch number and expiry date');
      }
      if (!details.trackExpiry && input.expiryDate) throw new BadRequestException('Enable expiration tracking before receiving expiring stock');
      if (details.quantity && input.type === 'openingStock') throw new ConflictException('Opening stock can only be recorded before other stock');
      if (input.supplierId) {
        const supplier = await transaction.get(this.db.collection('suppliers').doc(input.supplierId));
        if (supplier.get('isActive') !== true) throw new BadRequestException('Select an active supplier');
      }
      const open = await this.openBatches(transaction, product.id, false);
      if (open.length >= MAX_OPEN_BATCHES) throw new ConflictException('Close or consolidate open batches before receiving stock');
      const stamp = FieldValue.serverTimestamp();
      const batchNumber = input.batchNumber?.trim() || batch.id;
      const purchaseSnapshot = {
        productId: product.id, productName: details.name, supplierId: input.supplierId ?? null,
        invoiceNumber: input.invoiceNumber?.trim() || null, purchaseDate: input.purchaseDate, quantity: input.quantity, unitCostMinor: input.unitCostMinor,
      };
      transaction.create(batch, {
        ...purchaseSnapshot, batchNumber, manufacturedDate: input.manufacturedDate ?? null, expiryDate: input.expiryDate ?? null,
        expirySort: input.expiryDate ?? '9999-12-31', remaining: input.quantity, hasStock: true,
        createdAt: stamp, updatedAt: stamp, createdBy: actor.uid,
      });
      if (input.type === 'stockPurchase') transaction.create(purchase, { ...purchaseSnapshot, batchId: batch.id, createdAt: stamp, createdBy: actor.uid });
      return this.changeProduct(transaction, product, details, {
        delta: input.quantity, previous: details.quantity, type: input.type, reason: input.reason.trim(),
        relatedId: input.type === 'stockPurchase' ? purchase.id : batch.id,
        allocations: [{ batchId: batch.id, quantity: input.quantity, costMinor: input.unitCostMinor }],
      }, actor);
    });
    return { success: true, data: { productId: product.id, batchId: batch.id, quantity } };
  }

  async remove(input: StockOutDto, actor: Staff) {
    const product = this.product(input.productId);
    const quantity = await this.db.runTransaction(async (transaction) => {
      const row = (await transaction.get(product)).data();
      if (!row) throw new NotFoundException('Product not found');
      const batches = (await this.openBatches(transaction, product.id, false)).filter((batch) =>
        (!input.batchId || batch.id === input.batchId) && (input.type !== 'expiredStock' || batch.get('expirySort') <= this.today()),
      );
      if (row.quantity < input.quantity) throw new ConflictException('Insufficient stock');
      const allocations = this.allocate(batches, input.quantity);
      this.useBatches(transaction, batches, allocations);
      return this.changeProduct(transaction, product, row, {
        delta: -input.quantity, previous: row.quantity, type: input.type, reason: input.reason.trim(), relatedId: product.id, allocations,
      }, actor);
    });
    return { success: true, data: { productId: product.id, quantity } };
  }
}
