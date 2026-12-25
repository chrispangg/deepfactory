import assert from "node:assert/strict";
import { test } from "node:test";
import { addItem, applyCode, createCart, getTotal } from "../src/cart.js";

const MUG = { sku: "mug", name: "Mug", cents: 2000 };

test("adds the same item to one line", () => {
  const cart = createCart();
  addItem(cart, MUG);
  addItem(cart, MUG, 2);
  assert.equal(cart.lines.length, 1);
  assert.equal(getTotal(cart), 6000);
});

test("takes a discount off the total", () => {
  const cart = createCart();
  addItem(cart, MUG);
  applyCode(cart, "WELCOME10");
  assert.equal(getTotal(cart), 1800);
});

test("refuses an unknown code", () => {
  assert.throws(() => applyCode(createCart(), "FREE"), /Unknown code/);
});
