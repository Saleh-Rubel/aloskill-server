/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { allocateDiscount } from '../finance/finance.math.js';

/**
 * Pure bundle pricing, kept free of database and env imports so it can be
 * unit tested. Amounts are integer paisa (see finance.math `scaled`).
 */
export class BundleRuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
    this.name = 'BundleRuleError';
  }
}

/** Identifies a checkout line a bundle can cover: `course:<id>` or `ebook:<id>`. */
export const bundleKey = (kind: 'course' | 'ebook', id: string) => `${kind}:${id}`;
/**
 * A physical product line a combo covers. The quantity is part of the key, so
 * a combo of "2 pens + 1 notebook" only matches a checkout with exactly those
 * quantities (the combo checkout puts them in).
 */
export const productBundleKey = (id: string, quantity: number) => `product:${id}:${quantity}`;

export type BundleLine = { key: string | null; amount: bigint };
export type BundleRule = { id: string; title: string; price: bigint; keys: string[] };
export type BundleResult = {
  /** New line amounts, same order as the input lines. */
  amounts: bigint[];
  /** Bundle id per line, or null when the line is not part of a bundle. */
  bundleIds: (string | null)[];
  bundles: { id: string; title: string; price: bigint; regular: bigint; savings: bigint }[];
};

/**
 * Replaces the lines covered by each bundle with that line's share of the
 * bundle price, split in proportion to their normal prices (exact to the
 * paisa). Every item of a bundle must be in the checkout, and a line can
 * belong to one bundle only. If prices have dropped so the items now cost
 * less than the bundle, the buyer pays the lower normal total.
 */
export function applyBundles(lines: BundleLine[], bundles: BundleRule[]): BundleResult {
  const amounts = lines.map(l => l.amount);
  const bundleIds: (string | null)[] = lines.map(() => null);
  const summary: BundleResult['bundles'] = [];
  if (new Set(bundles.map(b => b.id)).size !== bundles.length) {
    throw new BundleRuleError('The same bundle was added twice. Refresh your checkout.');
  }
  for (const bundle of bundles) {
    if (bundle.keys.length < 2) {
      throw new BundleRuleError(`${bundle.title} is no longer available as a bundle.`, 409);
    }
    const indexes = bundle.keys.map(key => lines.findIndex(l => l.key === key));
    if (indexes.some(i => i < 0)) {
      throw new BundleRuleError(
        `Every item of ${bundle.title} must be in your checkout to get the bundle price.`,
        409
      );
    }
    if (indexes.some(i => bundleIds[i] !== null)) {
      throw new BundleRuleError(
        `${bundle.title} shares an item with another bundle in your checkout. Choose one of them.`,
        409
      );
    }
    const regularLines = indexes.map(i => amounts[i]);
    const regular = regularLines.reduce((a, b) => a + b, 0n);
    const price = bundle.price < regular ? bundle.price : regular;
    const shares = allocateDiscount(regularLines, price);
    indexes.forEach((lineIndex, k) => {
      amounts[lineIndex] = shares[k];
      bundleIds[lineIndex] = bundle.id;
    });
    summary.push({ id: bundle.id, title: bundle.title, price, regular, savings: regular - price });
  }
  return { amounts, bundleIds, bundles: summary };
}
