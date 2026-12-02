import {
  deleteDoc,
  doc,
  getDoc,
  increment,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import {
  countCouponUsageFromOrders,
  DEFAULT_COUPONS,
  DEFAULT_STORE_PRICING,
  deriveOrderTrackingKey,
  extractFirstName,
  generateOrderNumber,
  normalizeCouponCode,
  normalizeOrderNumber,
  ORDER_NUMBER_REGEX,
  TRACKING_KEY_REGEX,
  validateCheckoutForm,
  validateCouponInput,
  validatePricingConfigInput,
  type AdminRole,
  type AuditAction,
  type CouponRecord,
  type DiscountType,
  type FulfillmentStatus,
  type OrderItemSnapshot,
  type OrderRecord,
  type PaymentMethod,
  type PaymentStatus,
  type PaymentType,
  type StorePricingConfig,
} from '../utils/storeLogic';

function makeAuditId(): string {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `aud_${stamp}_${rand}`;
}

export async function logAdminAudit(
  action: AuditAction,
  targetId: string,
  summary: string
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.email) return;

  const logId = makeAuditId();
  const path = `audit_logs/${logId}`;
  try {
    await setDoc(doc(db, 'audit_logs', logId), {
      actorUid: user.uid,
      actorEmail: user.email,
      action,
      targetId: targetId.slice(0, 128),
      summary: summary.slice(0, 300),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function createCustomerOrder(params: {
  orderNumber: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingAddress: string;
  city: string;
  pincode: string;
  items: OrderItemSnapshot[];
  subtotal: number;
  discount: number;
  couponCode: string;
  shippingFee: number;
  codFee: number;
  totalPrice: number;
  paymentType: PaymentType;
  paymentMethod: PaymentMethod;
  paymentReference: string;
}): Promise<{ orderNumber: string; trackingKey: string }> {
  const validationError = validateCheckoutForm({
    name: params.customerName,
    email: params.customerEmail,
    phone: params.customerPhone,
    address: params.shippingAddress,
    city: params.city,
    pincode: params.pincode,
    paymentType: params.paymentType,
    paymentMethod: params.paymentMethod,
    paymentReference: params.paymentReference,
    itemCount: params.items.length,
  });

  if (validationError) {
    throw new Error(validationError);
  }

  const sanitizedItems: OrderItemSnapshot[] = params.items.slice(0, 20).map(item => ({
    id: item.id.slice(0, 80),
    name: item.name.slice(0, 120),
    price: Math.max(1, Math.round(item.price)),
    quantity: Math.max(1, Math.min(50, Math.round(item.quantity))),
    volume: (item.volume || 'Standard').slice(0, 80),
    image: (item.image || '/assets/discovery-box-new.jpg').slice(0, 200),
  }));

  const subtotal = Math.round(params.subtotal);
  const discount = Math.max(0, Math.min(subtotal, Math.round(params.discount)));
  const shippingFee = Math.max(0, Math.round(params.shippingFee));
  const codFee = params.paymentType === 'cod' ? Math.max(0, Math.round(params.codFee)) : 0;
  const totalPrice = subtotal - discount + shippingFee + codFee;

  const paymentStatus: PaymentStatus =
    params.paymentType === 'cod'
      ? 'pending_cod'
      : params.paymentReference.trim().length >= 4
        ? 'paid'
        : 'pending_verification';

  const normalizedEmail = params.customerEmail.trim().toLowerCase().slice(0, 160);
  const normalizedName = params.customerName.trim().slice(0, 120);
  const normalizedCity = params.city.trim().slice(0, 80);
  const normalizedCoupon = normalizeCouponCode(params.couponCode);
  const resolvedPaymentMethod: PaymentMethod =
    params.paymentType === 'cod' ? 'cod' : params.paymentMethod;
  const trackingKey = await deriveOrderTrackingKey(params.orderNumber, normalizedEmail);

  const orderPayload = {
    orderNumber: params.orderNumber,
    customerName: normalizedName,
    customerEmail: normalizedEmail,
    customerPhone: params.customerPhone.trim().slice(0, 24),
    shippingAddress: params.shippingAddress.trim().slice(0, 300),
    city: normalizedCity,
    pincode: params.pincode.trim().slice(0, 6),
    items: sanitizedItems,
    subtotal,
    discount,
    couponCode: normalizedCoupon,
    shippingFee,
    codFee,
    totalPrice,
    paymentType: params.paymentType,
    paymentMethod: resolvedPaymentMethod,
    paymentStatus,
    paymentReference: params.paymentReference.trim().slice(0, 80),
    fulfillmentStatus: 'placed' as FulfillmentStatus,
    trackingNumber: '',
    trackingKey,
    adminNotes: '',
    updatedBy: '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  // PII-free projection for customer self-service live tracking
  const trackingPayload = {
    trackingKey,
    orderNumber: params.orderNumber,
    customerFirstName: extractFirstName(normalizedName),
    city: normalizedCity,
    items: sanitizedItems,
    subtotal,
    discount,
    couponCode: normalizedCoupon,
    shippingFee,
    codFee,
    totalPrice,
    paymentType: params.paymentType,
    paymentMethod: resolvedPaymentMethod,
    paymentStatus,
    fulfillmentStatus: 'placed' as FulfillmentStatus,
    trackingNumber: '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const path = `orders/${params.orderNumber}`;
  try {
    let shouldIncrementCoupon = false;
    if (normalizedCoupon) {
      const couponSnap = await getDoc(doc(db, 'coupons', normalizedCoupon));
      if (couponSnap.exists()) {
        const couponData = couponSnap.data() as Partial<CouponRecord>;
        if (couponData.active === false) {
          throw new Error(
            `Coupon "${normalizedCoupon}" is currently paused. Remove it to place your order.`
          );
        }
        const maxUses = Math.max(0, Math.round(Number(couponData.maxUses) || 0));
        const currentUses = Math.max(0, Math.round(Number(couponData.usageCount) || 0));
        if (maxUses > 0 && currentUses >= maxUses) {
          throw new Error(
            `Coupon "${normalizedCoupon}" has reached its redemption limit (${maxUses}/${maxUses}). Remove it to continue.`
          );
        }
        shouldIncrementCoupon = true;
      }
    }

    const batch = writeBatch(db);
    batch.set(doc(db, 'orders', params.orderNumber), orderPayload);
    batch.set(doc(db, 'order_tracking', trackingKey), trackingPayload);
    if (shouldIncrementCoupon) {
      batch.update(doc(db, 'coupons', normalizedCoupon), {
        usageCount: increment(1),
        lastRedeemedOrder: params.orderNumber,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    return { orderNumber: params.orderNumber, trackingKey };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes('redemption limit') || error.message.includes('currently paused'))
    ) {
      throw error;
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function createAdminManualOrder(
  params: {
    orderNumber?: string;
    customerName: string;
    customerEmail: string;
    customerPhone: string;
    shippingAddress: string;
    city: string;
    pincode: string;
    items: OrderItemSnapshot[];
    discount: number;
    couponCode: string;
    shippingFee: number;
    codFee: number;
    paymentType: PaymentType;
    paymentMethod: PaymentMethod;
    paymentStatus: PaymentStatus;
    paymentReference: string;
    fulfillmentStatus: FulfillmentStatus;
    trackingNumber: string;
    adminNotes: string;
  },
  actorEmail: string
): Promise<{ orderNumber: string; trackingKey: string; totalPrice: number }> {
  const validationError = validateCheckoutForm({
    name: params.customerName,
    email: params.customerEmail,
    phone: params.customerPhone,
    address: params.shippingAddress,
    city: params.city,
    pincode: params.pincode,
    paymentType: params.paymentType,
    paymentMethod: params.paymentMethod,
    paymentReference: params.paymentReference,
    itemCount: params.items.length,
  });

  if (validationError) {
    throw new Error(validationError);
  }

  const sanitizedItems: OrderItemSnapshot[] = params.items.slice(0, 20).map(item => ({
    id: (item.id || 'custom-item').trim().slice(0, 80),
    name: item.name.trim().slice(0, 120),
    price: Math.max(1, Math.min(100000, Math.round(Number(item.price)))),
    quantity: Math.max(1, Math.min(50, Math.round(Number(item.quantity)))),
    volume: (item.volume || 'Standard').trim().slice(0, 80),
    image: (item.image || '/assets/discovery-box-new.jpg').trim().slice(0, 200),
  }));

  if (sanitizedItems.some(item => !item.name || !Number.isFinite(item.price) || item.price < 1)) {
    throw new Error('Every order item must have a valid product name and price.');
  }

  const subtotal = sanitizedItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  if (subtotal < 1 || subtotal > 500000) {
    throw new Error('Order subtotal must be between ₹1 and ₹5,00,000.');
  }

  const discount = Math.max(0, Math.min(subtotal, Math.round(Number(params.discount) || 0)));
  const shippingFee = Math.max(0, Math.min(5000, Math.round(Number(params.shippingFee) || 0)));
  const codFee =
    params.paymentType === 'cod'
      ? Math.max(0, Math.min(1000, Math.round(Number(params.codFee) || 0)))
      : 0;
  const totalPrice = subtotal - discount + shippingFee + codFee;
  if (totalPrice < 0 || totalPrice > 500000) {
    throw new Error('Computed order total exceeds supported range (₹0 to ₹5,00,000).');
  }

  const rawCustomOrderNo = params.orderNumber ? normalizeOrderNumber(params.orderNumber) : '';
  const orderNumber = rawCustomOrderNo || generateOrderNumber();
  if (!ORDER_NUMBER_REGEX.test(orderNumber)) {
    throw new Error('Order reference must match format TRC-XXXXXX-XXX (6–32 chars).');
  }

  const verifiedActorEmail = (auth.currentUser?.email || actorEmail).trim();
  const normalizedEmail = params.customerEmail.trim().toLowerCase().slice(0, 160);
  const normalizedName = params.customerName.trim().slice(0, 120);
  const normalizedCity = params.city.trim().slice(0, 80);
  const normalizedCoupon = normalizeCouponCode(params.couponCode);
  const resolvedPaymentMethod: PaymentMethod =
    params.paymentType === 'cod' ? 'cod' : 'upi';
  const cleanTrackingNumber = params.trackingNumber.trim().slice(0, 80);
  const cleanPaymentRef = params.paymentReference.trim().slice(0, 80);
  const cleanAdminNotes = params.adminNotes.trim().slice(0, 500);
  const trackingKey = await deriveOrderTrackingKey(orderNumber, normalizedEmail);

  const orderPayload = {
    orderNumber,
    customerName: normalizedName,
    customerEmail: normalizedEmail,
    customerPhone: params.customerPhone.trim().slice(0, 24),
    shippingAddress: params.shippingAddress.trim().slice(0, 300),
    city: normalizedCity,
    pincode: params.pincode.trim().slice(0, 6),
    items: sanitizedItems,
    subtotal,
    discount,
    couponCode: normalizedCoupon,
    shippingFee,
    codFee,
    totalPrice,
    paymentType: params.paymentType,
    paymentMethod: resolvedPaymentMethod,
    paymentStatus: params.paymentStatus,
    paymentReference: cleanPaymentRef,
    fulfillmentStatus: params.fulfillmentStatus,
    trackingNumber: cleanTrackingNumber,
    trackingKey,
    adminNotes: cleanAdminNotes,
    updatedBy: verifiedActorEmail,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const trackingPayload = {
    trackingKey,
    orderNumber,
    customerFirstName: extractFirstName(normalizedName),
    city: normalizedCity,
    items: sanitizedItems,
    subtotal,
    discount,
    couponCode: normalizedCoupon,
    shippingFee,
    codFee,
    totalPrice,
    paymentType: params.paymentType,
    paymentMethod: resolvedPaymentMethod,
    paymentStatus: params.paymentStatus,
    fulfillmentStatus: params.fulfillmentStatus,
    trackingNumber: cleanTrackingNumber,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const path = `orders/${orderNumber}`;
  try {
    if (rawCustomOrderNo) {
      const existingSnap = await getDoc(doc(db, 'orders', orderNumber));
      if (existingSnap.exists()) {
        throw new Error(`Order reference "${orderNumber}" already exists. Leave blank to auto-generate.`);
      }
    }

    let couponIncrementTarget: { code: string; nextUsage: number } | null = null;
    if (normalizedCoupon && params.fulfillmentStatus !== 'cancelled') {
      const couponSnap = await getDoc(doc(db, 'coupons', normalizedCoupon));
      if (couponSnap.exists()) {
        const currentUses = Math.max(
          0,
          Math.round(Number((couponSnap.data() as Partial<CouponRecord>).usageCount) || 0)
        );
        couponIncrementTarget = {
          code: normalizedCoupon,
          nextUsage: Math.min(1000000, currentUses + 1),
        };
      }
    }

    const batch = writeBatch(db);
    batch.set(doc(db, 'orders', orderNumber), orderPayload);
    batch.set(doc(db, 'order_tracking', trackingKey), trackingPayload);
    if (couponIncrementTarget) {
      batch.update(doc(db, 'coupons', couponIncrementTarget.code), {
        usageCount: couponIncrementTarget.nextUsage,
        lastRedeemedOrder: orderNumber,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }

  // Record audit trail independently after order commit succeeds
  try {
    await logAdminAudit(
      'order_created',
      orderNumber,
      `Created manual ${params.paymentType === 'prepaid' ? 'UPI' : 'COD'} order ${orderNumber} for ${normalizedName} (${normalizedCity}, ₹${totalPrice}, ${params.fulfillmentStatus})`
    );
  } catch (auditErr) {
    console.warn('Order created, but audit log write failed:', auditErr);
  }

  return { orderNumber, trackingKey, totalPrice };
}

export async function publishStorePricing(
  config: StorePricingConfig,
  actorEmail: string
): Promise<void> {
  const cleaned: StorePricingConfig = {
    discoverySetPrice: Math.round(Number(config.discoverySetPrice)),
    discoverySetInStock: Boolean(config.discoverySetInStock),
    fragrancePrices: Object.fromEntries(
      Object.entries(config.fragrancePrices).map(([k, v]) => [k, Math.round(Number(v))])
    ),
    fragranceStock: Object.fromEntries(
      Object.entries(config.fragranceStock).map(([k, v]) => [k, Boolean(v)])
    ),
    shippingFee: Math.round(Number(config.shippingFee)),
    freeShippingThreshold: Math.round(Number(config.freeShippingThreshold)),
    codEnabled: Boolean(config.codEnabled),
    codFee: Math.round(Number(config.codFee)),
    prepaidEnabled: Boolean(config.prepaidEnabled),
    featuredCouponCode: normalizeCouponCode(config.featuredCouponCode),
    promoBannerText: config.promoBannerText.trim().slice(0, 160),
    updatedBy: actorEmail,
  };

  const validationError = validatePricingConfigInput(cleaned);
  if (validationError) {
    throw new Error(validationError);
  }

  const path = 'store_config/pricing';
  try {
    await setDoc(doc(db, 'store_config', 'pricing'), {
      ...cleaned,
      updatedAt: serverTimestamp(),
    });
    await logAdminAudit(
      'pricing_updated',
      'pricing',
      `Published live pricing: Discovery Set ₹${cleaned.discoverySetPrice}, Shipping ₹${cleaned.shippingFee} (free over ₹${cleaned.freeShippingThreshold}), Featured code "${cleaned.featuredCouponCode || 'None'}"`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function createCoupon(
  input: {
    code: string;
    description: string;
    discountType: DiscountType;
    discountValue: number;
    applyPerItem: boolean;
    minOrderAmount: number;
    maxDiscount: number;
    active: boolean;
    maxUses: number;
  },
  actorEmail: string
): Promise<void> {
  const validationError = validateCouponInput(input);
  if (validationError) {
    throw new Error(validationError);
  }

  const code = normalizeCouponCode(input.code);
  const path = `coupons/${code}`;
  try {
    const existingSnap = await getDoc(doc(db, 'coupons', code));
    if (existingSnap.exists()) {
      throw new Error(`Coupon "${code}" already exists. Edit it instead of creating a duplicate.`);
    }

    await setDoc(doc(db, 'coupons', code), {
      code,
      description: input.description.trim().slice(0, 160),
      discountType: input.discountType,
      discountValue: Number(input.discountValue),
      applyPerItem: Boolean(input.applyPerItem),
      minOrderAmount: Math.round(Number(input.minOrderAmount)),
      maxDiscount: Math.round(Number(input.maxDiscount)),
      active: Boolean(input.active),
      usageCount: 0,
      maxUses: Math.round(Number(input.maxUses)),
      createdBy: actorEmail,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await logAdminAudit(
      'coupon_created',
      code,
      `Created coupon ${code} (${input.discountType === 'percent' ? `${input.discountValue}%` : `₹${input.discountValue}`} off)`
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateCoupon(
  coupon: CouponRecord,
  updates: Partial<{
    description: string;
    discountType: DiscountType;
    discountValue: number;
    applyPerItem: boolean;
    minOrderAmount: number;
    maxDiscount: number;
    active: boolean;
    usageCount: number;
    maxUses: number;
  }>
): Promise<void> {
  const merged = {
    code: coupon.code,
    description: (updates.description ?? coupon.description).trim().slice(0, 160),
    discountType: updates.discountType ?? coupon.discountType,
    discountValue: Number(updates.discountValue ?? coupon.discountValue),
    applyPerItem: Boolean(updates.applyPerItem ?? coupon.applyPerItem),
    minOrderAmount: Math.round(Number(updates.minOrderAmount ?? coupon.minOrderAmount)),
    maxDiscount: Math.round(Number(updates.maxDiscount ?? coupon.maxDiscount)),
    active: Boolean(updates.active ?? coupon.active),
    usageCount: Math.round(Number(updates.usageCount ?? coupon.usageCount)),
    maxUses: Math.round(Number(updates.maxUses ?? coupon.maxUses)),
  };

  const validationError = validateCouponInput(merged);
  if (validationError) {
    throw new Error(validationError);
  }

  const path = `coupons/${coupon.code}`;
  try {
    await updateDoc(doc(db, 'coupons', coupon.code), {
      description: merged.description,
      discountType: merged.discountType,
      discountValue: merged.discountValue,
      applyPerItem: merged.applyPerItem,
      minOrderAmount: merged.minOrderAmount,
      maxDiscount: merged.maxDiscount,
      active: merged.active,
      usageCount: merged.usageCount,
      maxUses: merged.maxUses,
      updatedAt: serverTimestamp(),
    });
    await logAdminAudit(
      'coupon_updated',
      coupon.code,
      `Updated coupon ${coupon.code}: ${merged.active ? 'Active' : 'Paused'}, ${merged.discountType === 'percent' ? `${merged.discountValue}%` : `₹${merged.discountValue}`}`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteCoupon(code: string): Promise<void> {
  const normalized = normalizeCouponCode(code);
  const path = `coupons/${normalized}`;
  try {
    await deleteDoc(doc(db, 'coupons', normalized));
    await logAdminAudit('coupon_deleted', normalized, `Deleted coupon code ${normalized}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function syncCouponUsageCounts(
  coupons: CouponRecord[],
  orders: OrderRecord[]
): Promise<number> {
  if (coupons.length === 0) return 0;
  const liveCounts = countCouponUsageFromOrders(orders);
  const drifted = coupons.filter(coupon => {
    const expected = Math.min(1000000, Math.max(0, liveCounts[coupon.code] ?? 0));
    return Math.round(Number(coupon.usageCount) || 0) !== expected;
  });

  if (drifted.length === 0) return 0;

  try {
    const batch = writeBatch(db);
    for (const coupon of drifted) {
      const expected = Math.min(1000000, Math.max(0, liveCounts[coupon.code] ?? 0));
      batch.update(doc(db, 'coupons', coupon.code), {
        usageCount: expected,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    return drifted.length;
  } catch (error) {
    console.warn('Coupon usage sync skipped:', error);
    return 0;
  }
}

async function resolveExistingTrackingKey(order: OrderRecord): Promise<string | null> {
  const candidate =
    order.trackingKey && TRACKING_KEY_REGEX.test(order.trackingKey)
      ? order.trackingKey
      : await deriveOrderTrackingKey(order.orderNumber, order.customerEmail);

  try {
    const snap = await getDoc(doc(db, 'order_tracking', candidate));
    return snap.exists() ? candidate : null;
  } catch {
    return null;
  }
}

export async function updateOrderRecord(
  order: OrderRecord,
  updates: {
    paymentStatus: PaymentStatus;
    paymentReference: string;
    fulfillmentStatus: FulfillmentStatus;
    trackingNumber: string;
    adminNotes: string;
  },
  actorEmail: string
): Promise<void> {
  const path = `orders/${order.orderNumber}`;
  const cleanTrackingNumber = updates.trackingNumber.trim().slice(0, 80);
  try {
    const candidateKey =
      order.trackingKey && TRACKING_KEY_REGEX.test(order.trackingKey)
        ? order.trackingKey
        : await deriveOrderTrackingKey(order.orderNumber, order.customerEmail);

    const existingTrackingKey = await resolveExistingTrackingKey(order);
    const batch = writeBatch(db);
    batch.update(doc(db, 'orders', order.orderNumber), {
      paymentStatus: updates.paymentStatus,
      paymentReference: updates.paymentReference.trim().slice(0, 80),
      fulfillmentStatus: updates.fulfillmentStatus,
      trackingNumber: cleanTrackingNumber,
      adminNotes: updates.adminNotes.trim().slice(0, 500),
      updatedBy: actorEmail,
      updatedAt: serverTimestamp(),
    });

    if (existingTrackingKey) {
      batch.update(doc(db, 'order_tracking', existingTrackingKey), {
        paymentStatus: updates.paymentStatus,
        fulfillmentStatus: updates.fulfillmentStatus,
        trackingNumber: cleanTrackingNumber,
        updatedAt: serverTimestamp(),
      });
    } else if (TRACKING_KEY_REGEX.test(candidateKey)) {
      // Backfill PII-free tracking mirror for orders created before order_tracking existed
      batch.set(doc(db, 'order_tracking', candidateKey), {
        trackingKey: candidateKey,
        orderNumber: order.orderNumber,
        customerFirstName: extractFirstName(order.customerName),
        city: order.city.trim().slice(0, 80),
        items: order.items.slice(0, 20),
        subtotal: Math.round(Number(order.subtotal)),
        discount: Math.round(Number(order.discount)),
        couponCode: order.couponCode || '',
        shippingFee: Math.round(Number(order.shippingFee)),
        codFee: Math.round(Number(order.codFee)),
        totalPrice: Math.round(Number(order.totalPrice)),
        paymentType: order.paymentType,
        paymentMethod: order.paymentMethod,
        paymentStatus: updates.paymentStatus,
        fulfillmentStatus: updates.fulfillmentStatus,
        trackingNumber: cleanTrackingNumber,
        createdAt: order.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    // Keep coupon usageCount synchronized when an order is cancelled or restored from cancelled
    const normalizedCoupon = normalizeCouponCode(order.couponCode || '');
    const wasActiveOrder = order.fulfillmentStatus !== 'cancelled';
    const isNowActiveOrder = updates.fulfillmentStatus !== 'cancelled';
    const couponDelta =
      normalizedCoupon && wasActiveOrder !== isNowActiveOrder
        ? isNowActiveOrder
          ? 1
          : -1
        : 0;

    if (couponDelta !== 0) {
      const couponSnap = await getDoc(doc(db, 'coupons', normalizedCoupon));
      if (couponSnap.exists()) {
        const currentUses = Math.max(
          0,
          Math.round(Number((couponSnap.data() as Partial<CouponRecord>).usageCount) || 0)
        );
        batch.update(doc(db, 'coupons', normalizedCoupon), {
          usageCount: Math.max(0, Math.min(1000000, currentUses + couponDelta)),
          updatedAt: serverTimestamp(),
        });
      }
    }

    await batch.commit();
    await logAdminAudit(
      'order_updated',
      order.orderNumber,
      `Updated ${order.orderNumber}: fulfillment=${updates.fulfillmentStatus}, payment=${updates.paymentStatus}${cleanTrackingNumber ? `, tracking=${cleanTrackingNumber}` : ''}`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteOrderRecord(order: OrderRecord): Promise<void> {
  const path = `orders/${order.orderNumber}`;
  try {
    const existingTrackingKey = await resolveExistingTrackingKey(order);
    const normalizedCoupon = normalizeCouponCode(order.couponCode || '');

    let couponDecrementTarget: { code: string; nextUsage: number } | null = null;
    if (normalizedCoupon && order.fulfillmentStatus !== 'cancelled') {
      const couponSnap = await getDoc(doc(db, 'coupons', normalizedCoupon));
      if (couponSnap.exists()) {
        const currentUses = Math.max(
          0,
          Math.round(Number((couponSnap.data() as Partial<CouponRecord>).usageCount) || 0)
        );
        couponDecrementTarget = {
          code: normalizedCoupon,
          nextUsage: Math.max(0, currentUses - 1),
        };
      }
    }

    const batch = writeBatch(db);
    batch.delete(doc(db, 'orders', order.orderNumber));
    if (existingTrackingKey) {
      batch.delete(doc(db, 'order_tracking', existingTrackingKey));
    }
    if (couponDecrementTarget) {
      batch.update(doc(db, 'coupons', couponDecrementTarget.code), {
        usageCount: couponDecrementTarget.nextUsage,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    await logAdminAudit(
      'order_deleted',
      order.orderNumber,
      `Permanently deleted order ${order.orderNumber} (${order.customerName}, ${order.paymentType.toUpperCase()}, ₹${order.totalPrice})`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function addAdminUser(
  input: { uid: string; email: string; displayName: string; role: AdminRole },
  actorEmail: string
): Promise<void> {
  const uid = input.uid.trim();
  const email = input.email.trim().toLowerCase();
  const displayName = input.displayName.trim();

  if (!/^[a-zA-Z0-9_-]{6,128}$/.test(uid)) {
    throw new Error('Firebase Auth UID must be 6–128 alphanumeric characters (or _ / -).');
  }
  if (!email.includes('@') || email.length < 5 || email.length > 160) {
    throw new Error('Please enter a valid verified Google email address.');
  }
  if (displayName.length < 1 || displayName.length > 100) {
    throw new Error('Display name must be between 1 and 100 characters.');
  }

  const path = `admins/${uid}`;
  try {
    await setDoc(doc(db, 'admins', uid), {
      uid,
      email,
      displayName,
      role: input.role,
      addedBy: actorEmail,
      createdAt: serverTimestamp(),
    });
    await logAdminAudit(
      'admin_added',
      uid,
      `Granted ${input.role} admin access to ${email} (${uid})`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function removeAdminUser(uid: string, email: string): Promise<void> {
  const path = `admins/${uid}`;
  try {
    await deleteDoc(doc(db, 'admins', uid));
    await logAdminAudit('admin_removed', uid, `Revoked admin access for ${email} (${uid})`);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function seedInitialStoreData(actorEmail: string): Promise<void> {
  const pricingRef = doc(db, 'store_config', 'pricing');
  try {
    const pricingSnap = await getDoc(pricingRef);
    if (!pricingSnap.exists()) {
      await publishStorePricing(DEFAULT_STORE_PRICING, actorEmail);
    }

    const defaultCoupon = DEFAULT_COUPONS[0];
    const couponRef = doc(db, 'coupons', defaultCoupon.code);
    const couponSnap = await getDoc(couponRef);
    if (!couponSnap.exists()) {
      await createCoupon(
        {
          code: defaultCoupon.code,
          description: defaultCoupon.description,
          discountType: defaultCoupon.discountType,
          discountValue: defaultCoupon.discountValue,
          applyPerItem: defaultCoupon.applyPerItem,
          minOrderAmount: defaultCoupon.minOrderAmount,
          maxDiscount: defaultCoupon.maxDiscount,
          active: defaultCoupon.active,
          maxUses: defaultCoupon.maxUses,
        },
        actorEmail
      );
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'store_config/pricing');
  }
}
