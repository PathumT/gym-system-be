import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FieldPath, FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { addDuration } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { normalizeName } from '../common/search';
import { ProductCategoryDto, ProductCategoryPatch, ProductDto, ProductPatch, StockAdjustmentDto, StockInDto, StockOutDto, SupplierDto, SupplierPatch, stockId } from './inventory.dto';
import { StockService } from './stock.service';
import { GymSettingsService } from '../settings/gym-settings.service';

function key(id: string) {
  if (typeof id !== 'string' || !stockId.test(id)) throw new BadRequestException('Invalid inventory identifier');
  return id;
}

async function page(query: FirebaseFirestore.Query, cursor?: string, anchor?: FirebaseFirestore.CollectionReference) {
  const limit = 20;
  if (cursor !== undefined) {
    if (anchor) {
      const document = await anchor.doc(key(cursor)).get();
      if (!document.exists) throw new BadRequestException('Invalid inventory cursor');
      query = query.startAfter(document);
    } else query = query.startAfter(key(cursor));
  }
  const { docs } = await query.limit(limit + 1).get();
  const items = docs.slice(0, limit);
  const hasMore = docs.length > limit;
  return { success: true, data: items.map((item) => {
    const { imagePath, ...data } = item.data();
    return { ...data, id: item.id, ...(imagePath ? { hasImage: true } : {}) };
  }),
    pagination: { limit, hasMore, nextCursor: hasMore ? items.at(-1)?.id : null } };
}

function searchTerm(search?: string) {
  if (search !== undefined && (typeof search !== 'string' || search.length > 120)) throw new BadRequestException('Invalid search');
  return normalizeName(search ?? '');
}

@ApiTags('Inventory, products, and suppliers')
@ApiBearerAuth()
@Roles('administrator', 'cashier')
@Controller()
export class InventoryController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly stock: StockService, private readonly settings: GymSettingsService) {}
  private get db() { return this.firebase.db; }
  private get products() { return this.db.collection('products'); }
  private get suppliers() { return this.db.collection('suppliers'); }
  private get categories() { return this.db.collection('productCategories'); }

  @Get('products')
  async listProducts(
    @Query('search') search?: string, @Query('cursor') cursor?: string, @Query('status') status = 'active',
    @Query('categoryId') categoryId?: string, @Query('supplierId') supplierId?: string, @Query('barcode') barcode?: string,
    @Query('sellable') sellable?: string,
  ) {
    if (!['active', 'archived', 'all'].includes(status)) throw new BadRequestException('Invalid product status');
    if (barcode !== undefined && (typeof barcode !== 'string' || !/^[\w-]{1,80}$/.test(barcode))) throw new BadRequestException('Invalid barcode');
    let query: FirebaseFirestore.Query = this.products;
    if (status !== 'all') query = query.where('isActive', '==', status === 'active');
    if (categoryId) query = query.where('categoryId', '==', key(categoryId));
    if (supplierId) query = query.where('supplierId', '==', key(supplierId));
    if (barcode) query = query.where('barcode', '==', barcode);
    const term = searchTerm(search);
    if (term) query = query.where('normalizedName', '>=', term).where('normalizedName', '<', term + '\uf8ff');
    const result = await page(query.orderBy('normalizedName'), cursor, this.products);
    if (sellable !== 'true') return result;
    return { ...result, data: await Promise.all(result.data.map(async (row: DocumentData) => ({
      ...row, quantity: row.trackExpiry ? await this.stock.sellableQuantity(row.id) : row.quantity,
    }))) };
  }

  @Get('products/:id')
  getProduct(@Param('id') id: string) { return this.getRecord(this.products, id); }

  @Post('products')
  createProduct(@Body() input: ProductDto, @CurrentStaff() actor: Staff) { return this.saveProduct(input, actor); }

  @Patch('products/:id')
  editProduct(@Param('id') id: string, @Body() input: ProductPatch, @CurrentStaff() actor: Staff) {
    return this.saveProduct(input, actor, id);
  }

  @Delete('products/:id')
  archiveProduct(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.setActive(this.products, id, false, actor); }

  @Post('products/:id/restore')
  restoreProduct(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.setActive(this.products, id, true, actor); }

  private async saveProduct(input: Partial<ProductDto>, actor: Staff, id?: string) {
    const ref = id ? this.products.doc(key(id)) : this.products.doc();
    const counter = this.db.doc('counters/products');
    const skuKey = (sku: string) => this.db.collection('productSkuKeys').doc(createHash('sha256').update(sku.toLowerCase()).digest('hex'));
    await this.db.runTransaction(async (transaction) => {
      const prior = (await transaction.get(ref)).data();
      if (id && !prior) throw new NotFoundException('Product not found');
      const provided = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      const next: DocumentData = {
        quantity: 0, isActive: true, ...prior, ...provided,
        minimumStock: provided.minimumStock ?? prior?.minimumStock ?? this.settings.get('lowStockThreshold', this.settings.defaults().lowStockThreshold),
      };
      const name = String(next.name).trim();
      const sku = String(next.sku).toUpperCase();
      if (!prior || prior.categoryId !== next.categoryId) {
        const category = await transaction.get(this.categories.doc(next.categoryId));
        if (category.get('isActive') !== true) throw new BadRequestException('Select an active product category');
      }
      if (next.supplierId && (!prior || prior.supplierId !== next.supplierId)) {
        const supplier = await transaction.get(this.suppliers.doc(next.supplierId));
        if (supplier.get('isActive') !== true) throw new BadRequestException('Select an active supplier');
      }
      if (prior?.quantity && prior.trackExpiry !== next.trackExpiry) {
        throw new ConflictException('Clear existing stock before changing expiration tracking');
      }
      const skuRef = skuKey(sku);
      if (prior?.sku !== sku && (await transaction.get(skuRef)).exists) throw new ConflictException('SKU already exists');
      const sequence = prior ? null : ((await transaction.get(counter)).get('value') ?? 0) + 1;
      const stamp = FieldValue.serverTimestamp();
      if (sequence !== null) {
        transaction.set(counter, { value: sequence });
        next.reference = `GYM-PRD-${String(sequence).padStart(6, '0')}`;
        next.createdAt = stamp;
        next.createdBy = actor.uid;
      }
      if (prior?.sku !== sku) {
        transaction.create(skuRef, { productId: ref.id });
        if (prior?.sku) transaction.delete(skuKey(prior.sku));
      }
      transaction.set(ref, {
        ...next, name, sku, normalizedName: normalizeName(name),
        isLowStock: next.quantity <= next.minimumStock, unitGrossProfitMinor: next.priceMinor - next.unitCostMinor,
        updatedAt: stamp, updatedBy: actor.uid,
      });
    });
    return this.getProduct(ref.id);
  }

  @Get('product-categories')
  getCategories(@Query('cursor') cursor?: string) { return page(this.categories.orderBy(FieldPath.documentId()), cursor); }

  @Post('product-categories')
  @Roles('administrator')
  addCategory(@Body() input: ProductCategoryDto, @CurrentStaff() actor: Staff) {
    return this.saveRecord(this.categories, input, actor);
  }

  @Patch('product-categories/:id')
  @Roles('administrator')
  editCategory(@Param('id') id: string, @Body() input: ProductCategoryPatch, @CurrentStaff() actor: Staff) {
    return this.saveRecord(this.categories, input, actor, id);
  }

  @Delete('product-categories/:id')
  @Roles('administrator')
  archiveCategory(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.setActive(this.categories, id, false, actor); }

  @Post('product-categories/:id/restore')
  @Roles('administrator')
  restoreCategory(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.setActive(this.categories, id, true, actor); }

  @Get('suppliers')
  listSuppliers(@Query('search') search?: string, @Query('cursor') cursor?: string) {
    const term = searchTerm(search);
    let query: FirebaseFirestore.Query = this.suppliers;
    if (term) query = query.where('normalizedName', '>=', term).where('normalizedName', '<', term + '\uf8ff');
    return page(query.orderBy('normalizedName'), cursor, this.suppliers);
  }

  @Get('suppliers/:id')
  supplier(@Param('id') id: string) { return this.getRecord(this.suppliers, id); }

  @Post('suppliers')
  createSupplier(@Body() input: SupplierDto, @CurrentStaff() actor: Staff) {
    return this.saveRecord(this.suppliers, input, actor);
  }

  @Patch('suppliers/:id')
  changeSupplier(@Param('id') id: string, @Body() input: SupplierPatch, @CurrentStaff() actor: Staff) {
    return this.saveRecord(this.suppliers, input, actor, id);
  }

  @Delete('suppliers/:id')
  archiveSupplier(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.setActive(this.suppliers, id, false, actor); }

  @Post('suppliers/:id/restore')
  restoreSupplier(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.setActive(this.suppliers, id, true, actor); }

  @Get('suppliers/:id/purchases')
  getPurchases(@Param('id') id: string, @Query('cursor') cursor?: string) {
    const collection = this.db.collection('stockPurchases');
    return page(collection.where('supplierId', '==', key(id)).orderBy('purchaseDate', 'desc'), cursor, collection);
  }

  private async getRecord(collection: FirebaseFirestore.CollectionReference, id: string) {
    const record = await collection.doc(key(id)).get();
    if (!record.exists) throw new NotFoundException('Inventory record not found');
    const { imagePath, ...data } = record.data()!;
    return { success: true, data: { ...data, id, ...(imagePath ? { hasImage: true } : {}) } };
  }

  private async setActive(collection: FirebaseFirestore.CollectionReference, id: string, isActive: boolean, actor: Staff) {
    return this.saveRecord(collection, { isActive }, actor, id);
  }

  private async saveRecord(collection: FirebaseFirestore.CollectionReference, input: object, actor: Staff, id?: string) {
    const ref = id ? collection.doc(key(id)) : collection.doc();
    const values = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    const stamp = FieldValue.serverTimestamp();
    if (typeof values.name === 'string') {
      values.name = values.name.trim();
      values.normalizedName = normalizeName(values.name);
    }
    await this.db.runTransaction(async (transaction) => {
      if (id && !(await transaction.get(ref)).exists) throw new NotFoundException('Inventory record not found');
      if (values.categoryIds?.length) {
        const categories = await transaction.getAll(...values.categoryIds.map((categoryId: string) => this.categories.doc(categoryId)));
        if (categories.some((category) => category.get('isActive') !== true)) throw new BadRequestException('Use active product categories');
      }
      transaction.set(ref, {
        ...(id ? {} : { isActive: true, createdBy: actor.uid, createdAt: stamp }),
        ...values, updatedBy: actor.uid, updatedAt: stamp,
      }, { merge: true });
    });
    return this.getRecord(collection, ref.id);
  }

  @Post('inventory/stock-in')
  stockIn(@Body() input: StockInDto, @CurrentStaff() actor: Staff) { return this.stock.receive(input, actor); }

  @Post('inventory/stock-out')
  stockOut(@Body() input: StockOutDto, @CurrentStaff() actor: Staff) { return this.stock.remove(input, actor); }

  @Post('inventory/stock-adjustment')
  stockAdjustment(@Body() input: StockAdjustmentDto, @CurrentStaff() actor: Staff) {
    const type = 'manualAdjustment';
    if (input.direction === 'decrease') return this.stock.remove({ ...input, type }, actor);
    if (input.unitCostMinor == null) throw new BadRequestException('Enter the cost for the added stock');
    return this.stock.receive({
      ...input, type, unitCostMinor: input.unitCostMinor,
      purchaseDate: input.purchaseDate ?? this.stock.today(),
    }, actor);
  }

  @Get('inventory/stock-movements')
  movements(@Query('productId') productId?: string, @Query('cursor') cursor?: string) {
    const rows = this.db.collection('stockMovements');
    const query = productId ? rows.where('productId', '==', key(productId)) : rows;
    return page(query.orderBy('createdAt', 'desc'), cursor, rows);
  }

  @Get('inventory/low-stock')
  lowStock(@Query('cursor') cursor?: string) {
    return page(this.products.where('isActive', '==', true).where('isLowStock', '==', true).orderBy(FieldPath.documentId()), cursor);
  }

  @Get('inventory/out-of-stock')
  outOfStock(@Query('cursor') cursor?: string) {
    return page(this.products.where('isActive', '==', true).where('quantity', '==', 0).orderBy(FieldPath.documentId()), cursor);
  }

  @Get('inventory/expiring-products')
  expiring(@Query('cursor') cursor?: string) {
    const batch = this.db.collection('productBatches');
    const today = this.stock.today();
    return page(batch.where('hasStock', '==', true).where('expirySort', '>', today)
      .where('expirySort', '<=', addDuration(today, 30, 'days')).orderBy('expirySort'), cursor, batch);
  }

  @Get('inventory/batches')
  batches(@Query('productId') productId?: string, @Query('cursor') cursor?: string) {
    const batch = this.db.collection('productBatches');
    const query = productId ? batch.where('productId', '==', key(productId)) : batch;
    return page(query.orderBy('expirySort'), cursor, batch);
  }
}
