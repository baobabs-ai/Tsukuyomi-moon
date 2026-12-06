import { addMoneyWallet, emptyMoneyWallet } from '../shared/admin-money';
import type { MoneyCosts, MoneySales } from '../shared/admin-money';
import { errorResponse, jsonResponse, parseJsonBody } from './http';
import { reconcileProcessingFees } from './processing-fees';
import type { WorkerEnv } from './types';

const COST_COLUMNS = `stripe_other_cents AS stripeOtherCents, funding_cents AS fundingCents,
  operating_cents AS operatingCents, tax_cents AS taxCents, revision`;

async function moneySummary(env: WorkerEnv): Promise<Response> {
  const [sales, costs] = await Promise.all([
    env.DB.prepare(
      `SELECT
      COALESCE(SUM(CASE WHEN currency = 'usd' THEN amount_cents END), 0) AS grossCents,
      COALESCE(SUM(CASE WHEN currency = 'usd' THEN amount_refunded_cents END), 0) AS refundCents,
      COALESCE(SUM(CASE WHEN currency = 'usd' THEN dispute_cents END), 0) AS disputedCents,
      COALESCE(SUM(CASE WHEN currency = 'usd' THEN processing_fee_cents END), 0) AS processingFeeCents,
      COUNT(CASE WHEN currency = 'usd' AND amount_cents > 0 AND processing_fee_cents IS NULL THEN 1 END) AS pendingFees,
      COUNT(CASE WHEN currency != 'usd' THEN 1 END) AS otherCurrencyPayments FROM payments`,
    ).first<MoneySales>(),
    env.DB.prepare(
      `SELECT ` + COST_COLUMNS + ' FROM admin_money_costs WHERE id = 1',
    ).first<MoneyCosts>(),
  ]);
  if (!sales || !costs) throw new Error('Money report unavailable');
  return jsonResponse({ sales, costs });
}

async function walletPage(env: WorkerEnv, cursor: string): Promise<Response> {
  const ledgers = env.CREDIT_LEDGER;
  if (!ledgers) return errorResponse(503, 'LEDGER_UNAVAILABLE', 'Credit ledgers are unavailable.');
  const pageSize = 24;
  const { results } = await env.DB.prepare('SELECT id FROM users WHERE id > ? ORDER BY id LIMIT ?')
    .bind(cursor, pageSize + 1)
    .all<{ id: string }>();
  const page = results.slice(0, pageSize);
  const rows = await Promise.all(page.map((user) => ledgers.getByName(user.id).getMoneyTotals()));
  const totals = emptyMoneyWallet();
  for (const row of rows) addMoneyWallet(totals, row);
  return jsonResponse({ totals, next: results.length > pageSize ? page.at(-1)?.id : null });
}

async function saveCosts(request: Request, env: WorkerEnv): Promise<Response> {
  const parsed = await parseJsonBody<MoneyCosts>(request, 2048);
  if (!parsed.ok) return parsed.response;
  const c = parsed.data;
  const values = [
    c?.stripeOtherCents,
    c?.fundingCents,
    c?.operatingCents,
    c?.taxCents,
    c?.revision,
  ];
  if (!values.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000_000)) {
    return errorResponse(400, 'INVALID_COSTS', 'Enter nonnegative USD amounts in cents.');
  }
  const result = await env.DB.prepare(
    `UPDATE admin_money_costs SET stripe_other_cents = ?,
    funding_cents = ?, operating_cents = ?, tax_cents = ?, revision = revision + 1
    WHERE id = 1 AND revision = ?`,
  )
    .bind(...values)
    .run();
  if (result.meta?.changes !== 1) {
    return errorResponse(
      409,
      'COSTS_CHANGED',
      'Costs changed in another tab. Refresh before editing.',
    );
  }
  return jsonResponse({ ok: true });
}

/** The existing owner gate and same-origin protection run before these routes. */
export async function handleAdminMoney(
  request: Request,
  url: URL,
  env: WorkerEnv,
): Promise<Response | null> {
  if (url.pathname === '/api/admin/money' && request.method === 'GET') return moneySummary(env);
  if (url.pathname === '/api/admin/money/wallets' && request.method === 'GET')
    return walletPage(env, url.searchParams.get('after') ?? '');
  if (url.pathname === '/api/admin/money/costs' && request.method === 'PUT')
    return saveCosts(request, env);
  if (url.pathname === '/api/admin/money/fees' && request.method === 'POST') {
    await reconcileProcessingFees(env);
    return moneySummary(env);
  }
  return null;
}
