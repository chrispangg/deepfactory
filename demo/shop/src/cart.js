const DISCOUNTS = { WELCOME10: 10, STAFF25: 25 };

export function createCart() {
  return { lines: [], codes: [] };
}

export function addItem(cart, item, quantity = 1) {
  if (!Number.isInteger(quantity) || quantity < 1) throw new RangeError("Quantity must be a whole number above 0.");
  const line = cart.lines.find(({ sku }) => sku === item.sku);
  if (line) line.quantity += quantity;
  else cart.lines.push({ ...item, quantity });
}

export function applyCode(cart, code) {
  if (!Object.hasOwn(DISCOUNTS, code)) throw new Error(`Unknown code: ${code}`);
  cart.codes.push(code);
}

/** The total in cents. */
export function getTotal(cart) {
  const full = cart.lines.reduce((sum, { cents, quantity }) => sum + cents * quantity, 0);
  return cart.codes.reduce((sum, code) => Math.round(sum * (1 - DISCOUNTS[code] / 100)), full);
}
