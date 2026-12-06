/** USD amounts are in cents, except provider usage (nanodollars). Wallet amounts are in microcredits. */
export interface MoneyCosts {
  stripeOtherCents: number;
  fundingCents: number;
  operatingCents: number;
  taxCents: number;
  revision: number;
}

export interface MoneySales {
  grossCents: number;
  refundCents: number;
  disputedCents: number;
  processingFeeCents: number;
  pendingFees: number;
  otherCurrencyPayments: number;
}

export interface MoneyWallet {
  aiNanoUsd: number;
  unpricedRequests: number;
  starterMicro: number;
  subscriptionMicro: number;
  topupMicro: number;
}

export interface MoneyReport {
  sales: MoneySales;
  costs: MoneyCosts;
}

export interface MoneyWalletPage {
  totals: MoneyWallet;
  next: string | null;
}

export function emptyMoneyWallet(): MoneyWallet {
  return {
    aiNanoUsd: 0,
    unpricedRequests: 0,
    starterMicro: 0,
    subscriptionMicro: 0,
    topupMicro: 0,
  };
}

export function addMoneyWallet(total: MoneyWallet, row: MoneyWallet): void {
  total.aiNanoUsd += row.aiNanoUsd;
  total.unpricedRequests += row.unpricedRequests;
  total.starterMicro += row.starterMicro;
  total.subscriptionMicro += row.subscriptionMicro;
  total.topupMicro += row.topupMicro;
}

export function moneyResult(report: MoneyReport, wallet: MoneyWallet) {
  const { sales, costs } = report;
  const salesAfterRefunds = (sales.grossCents - sales.refundCents) / 100;
  const netSales = salesAfterRefunds - costs.taxCents / 100;
  const fees = (sales.processingFeeCents + costs.stripeOtherCents + costs.fundingCents) / 100;
  const ai = wallet.aiNanoUsd / 1_000_000_000;
  const incomplete =
    sales.pendingFees > 0 || sales.otherCurrencyPayments > 0 || wallet.unpricedRequests > 0;
  const recordedSubtotal =
    netSales - sales.disputedCents / 100 - fees - ai - costs.operatingCents / 100;
  const profit = incomplete ? null : recordedSubtotal;
  const margin = profit !== null && netSales > 0 ? profit / netSales : null;
  return { salesAfterRefunds, fees, ai, recordedSubtotal, profit, margin };
}
