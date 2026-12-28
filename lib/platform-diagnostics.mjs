export function cancellationCategory(reason) {
  const value = String(reason || '').toLowerCase();
  if (/no longer needed|不想要/.test(value)) {
    return 'buyer_no_longer_needed';
  }
  if (/overdue to pay|超时支付|trễ hạn thanh toán/.test(value)) {
    return 'payment_timeout';
  }
  if (
    /change payment method|payment method not available|付款方式/.test(value)
  ) {
    return 'payment_method_change';
  }
  if (/voucher|优惠券/.test(value)) {
    return 'voucher_or_reorder';
  }
  if (
    /better price|discount not as expected|high delivery costs|pricing error|更优惠|价格|折扣/
      .test(value)
  ) {
    return 'price_or_discount';
  }
  if (
    /shipping address|收货地址|color|colour|尺寸|item sooner|预计送达时间过晚/
      .test(value)
  ) {
    return 'delivery_or_variant_change';
  }
  if (
    /seller|out of stock|package lost|delivery failed|inbound failed|collection time out|risk review|wasn't shipped on time|was not shipped on time|unable to deliver|包裹丢失|包裹送达失败|商家申请|无法送达/
      .test(value)
  ) {
    return 'seller_or_fulfillment';
  }
  return 'other';
}
