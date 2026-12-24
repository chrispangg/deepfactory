/**
 * The agent that `record.ts` uses. Its choices are written here, not made by a model, but its edits
 * to the shop and its test runs are real. The server runs it once for each stage.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const PACE_MS = Number(process.env.DEMO_PACE ?? 0);
const prompt = Bun.argv[2] ?? "";
const stage = /^Blueprint Stage: (.+)$/m.exec(prompt)?.[1] ?? "";
const task = /^Task: (.+)$/m.exec(prompt)?.[1] ?? "";
let calls = 0;

const emit = (event: Record<string, unknown>) => console.log(JSON.stringify(event));
const pause = (share = 1) => Bun.sleep(PACE_MS * share);
async function say(text: string) {
  emit({ kind: "assistant_text", text });
  await pause();
}
async function tool(name: string, input: Record<string, unknown>, run: () => string) {
  const callId = `${stage}-${++calls}`;
  emit({ kind: "tool_use", callId, name, input });
  await pause();
  emit({ kind: "tool_result", callId, output: run() });
  await pause(0.4);
}
const read = (path: string) => tool("Read", { path }, () => readFileSync(path, "utf8"));
const edit = (path: string, from: string, to: string) =>
  tool("Edit", { path }, () => {
    const text = readFileSync(path, "utf8");
    if (!text.includes(from)) throw new Error(`${path} has no: ${from}`);
    writeFileSync(path, text.replace(from, to));
    return "Saved";
  });
const addTest = (text: string) =>
  tool("Edit", { path: "test/cart.test.js" }, () => {
    appendFileSync("test/cart.test.js", text);
    return "Saved";
  });
const runTests = () =>
  tool("Bash", { command: "node --test" }, () => {
    const { stdout } = Bun.spawnSync(["node", "--test", "--test-reporter=spec"]);
    return stdout.toString().replaceAll(/ \([\d.]+ms\)/g, "").replace(/^ℹ duration.*$/m, "").trim();
  });
const hasTest = (name: string) => readFileSync("test/cart.test.js", "utf8").includes(name);

interface Job {
  match: RegExp;
  plan: string;
  /** Set when the plan was sent back. */
  replan?: string;
  build: () => Promise<void>;
  test: { name: string; code: string };
  /** Leaves the test out the first time, so the check sends it back. */
  forgetsTest?: boolean;
  done: string;
}

const IMPORT = 'import { addItem, applyCode, createCart, getTotal } from "../src/cart.js";';
const JOBS: Job[] = [
  {
    match: /discount code/i,
    plan: `\`applyCode\` adds the code to the cart every time, so \`WELCOME10\` used twice takes 10% off twice.

- **Change** \`src/cart.js\`: refuse a code the cart already has.
- **Test** in \`test/cart.test.js\`: using the same code twice fails, and the total only drops once.
- **Unclear:** nothing. Two different codes still work together, as they do today.

This affects prices, so it needs approval.`,
    replan: `- **Change** \`src/cart.js\`: refuse a code the cart already has, with a message the shopper can read.
- **Test** in \`test/cart.test.js\`: using the same code twice fails, and the total only drops once.

This affects prices, so it needs approval.`,
    build: () =>
      edit(
        "src/cart.js",
        "  cart.codes.push(code);",
        "  if (cart.codes.includes(code)) throw new Error(`You already used ${code}.`);\n  cart.codes.push(code);",
      ),
    test: {
      name: "refuses the same code twice",
      code: `
test("refuses the same code twice", () => {
  const cart = createCart();
  addItem(cart, MUG);
  applyCode(cart, "WELCOME10");
  assert.throws(() => applyCode(cart, "WELCOME10"), /already used/);
  assert.equal(getTotal(cart), 1800);
});
`,
    },
    forgetsTest: true,
    done: "A discount code now works once per cart. Using it again shows \"You already used WELCOME10.\" and leaves the total alone. A new test covers it.",
  },
  {
    match: /99/,
    plan: `- **Change** \`src/cart.js\`: \`addItem\` refuses to go above 99 of one item.
- **Test** in \`test/cart.test.js\`: 99 works, and one more fails.`,
    build: () =>
      edit(
        "src/cart.js",
        "  if (line) line.quantity += quantity;",
        '  if ((line?.quantity ?? 0) + quantity > 99) throw new RangeError("You can buy up to 99 of one item.");\n  if (line) line.quantity += quantity;',
      ),
    test: {
      name: "stops at 99 of one item",
      code: `
test("stops at 99 of one item", () => {
  const cart = createCart();
  addItem(cart, MUG, 99);
  assert.throws(() => addItem(cart, MUG), /up to 99/);
  assert.equal(cart.lines[0].quantity, 99);
});
`,
    },
    done: "A cart now holds up to 99 of one item. Adding more shows a message and leaves the cart as it was. A new test covers it.",
  },
  {
    match: /saves/i,
    plan: `- **Change** \`src/cart.js\`: add \`getSaving\`, the full amount less the discounted one.
- **Test** in \`test/cart.test.js\`: a $20 mug with 10% off saves $2.`,
    build: async () => {
      await edit(
        "src/cart.js",
        "/** The total in cents. */",
        `/** What the codes take off, in cents. */
export function getSaving(cart) {
  return getTotal({ ...cart, codes: [] }) - getTotal(cart);
}

/** The total in cents. */`,
      );
      await edit("test/cart.test.js", IMPORT, IMPORT.replace("getTotal", "getSaving, getTotal"));
    },
    test: {
      name: "says how much a code saves",
      code: `
test("says how much a code saves", () => {
  const cart = createCart();
  addItem(cart, MUG);
  applyCode(cart, "WELCOME10");
  assert.equal(getSaving(cart), 200);
});
`,
    },
    done: "The cart can now say how much a code saves, through `getSaving`. Totals are the same as before. A new test covers it.",
  },
  {
    match: /remove/i,
    plan: `- **Change** \`src/cart.js\`: add \`removeItem\`, which takes the whole line out.
- **Test** in \`test/cart.test.js\`: the item goes and the others stay.`,
    build: async () => {
      await edit(
        "src/cart.js",
        "export function applyCode",
        `export function removeItem(cart, sku) {
  cart.lines = cart.lines.filter((line) => line.sku !== sku);
}

export function applyCode`,
      );
      await edit("test/cart.test.js", IMPORT, IMPORT.replace("getTotal", "getTotal, removeItem"));
    },
    test: {
      name: "removes one item and keeps the rest",
      code: `
test("removes one item and keeps the rest", () => {
  const cart = createCart();
  addItem(cart, MUG);
  addItem(cart, { sku: "tea", name: "Tea", cents: 900 });
  removeItem(cart, "mug");
  assert.deepEqual(cart.lines.map(({ sku }) => sku), ["tea"]);
});
`,
    },
    done: "Shoppers can take an item out of the cart, through `removeItem`. Everything else in the cart stays. A new test covers it.",
  },
];

const job = JOBS.find(({ match }) => match.test(task));
if (!job) throw new Error(`No job for: ${task}`);

emit({ kind: "session_init", sessionId: `demo-${stage}` });
switch (stage) {
  case "plan":
    await read("src/cart.js");
    await read("test/cart.test.js");
    await say(/^Gate Feedback:/m.test(prompt) && job.replan ? job.replan : job.plan);
    break;
  case "build": {
    const isRetry = /if \(cart\.codes\.includes/.test(readFileSync("src/cart.js", "utf8"));
    if (!isRetry) await job.build();
    if (!job.forgetsTest || isRetry) await addTest(job.test.code);
    await runTests();
    await say(isRetry ? "Added the missing test. Every test passes." : "The change is in. Every test passes.");
    break;
  }
  case "check":
    await tool("Bash", { command: "git diff HEAD" }, () => Bun.spawnSync(["git", "diff", "HEAD"]).stdout.toString());
    await runTests();
    await say(
      hasTest(job.test.name)
        ? "The check passed. The tests pass, one covers the change, and nothing else moved."
        : "The check failed. The change is right, but no test uses the same code twice, so the bug could come back.",
    );
    break;
  default:
    await say(job.done);
}
emit({ kind: "run_completed", status: "succeeded" });
