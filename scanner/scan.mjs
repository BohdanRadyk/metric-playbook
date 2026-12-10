// Daily scanner: discovers Metric LP wallets, scans their positions, checks Hyperliquid hedges,
// and writes site/data.json for the static site.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { loadPools, discover, scanWallet, hedgeCheck, log, CHAIN_BY_ID } from "./core.mjs";

const BUDGET_MIN = Number(process.env.BUDGET_MINUTES || 300); // stay under the 6h Actions limit
const HEDGE_MIN_VALUE = Number(process.env.HEDGE_MIN_VALUE || 1000);
const SITE_MIN_VALUE = Number(process.env.SITE_MIN_VALUE || 50);
// QUICK=1: a few-hours refresh of wallets that matter most (money in pools), no discovery of new wallets
const QUICK = process.env.QUICK === "1";
const QUICK_MIN_VALUE = Number(process.env.QUICK_MIN_VALUE || 3000);
const RESCAN_HOURS = Number(process.env.RESCAN_HOURS || (QUICK ? 5 : 20));
const started = Date.now();
const timeLeft = () => BUDGET_MIN * 60000 - (Date.now() - started);

const readJson = async (p, d) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };

await mkdir("data", { recursive: true });
await mkdir("site", { recursive: true });
const state = await readJson("data/state.json", { chains: {}, wallets: {} });
const results = await readJson("data/results.json", {});

const pools = await loadPools();
const poolIndex = Object.fromEntries(pools.map((p) => [p.address, p]));
await writeFile("data/pools.json", JSON.stringify(pools));
log(`pools: ${pools.length}`);

if (!QUICK) await discover(pools, state);
await writeFile("data/state.json", JSON.stringify(state));
log(`known wallets: ${Object.keys(state.wallets).length}`);

// Order: never scanned first, then wallets that had value last time, then oldest scan.
const queue = Object.entries(state.wallets)
  .filter(([a, w]) => Date.now() - (w.lastScanned || 0) > RESCAN_HOURS * 3600000 && (!QUICK || (results[a]?.value || 0) >= QUICK_MIN_VALUE))
  .sort(([a, wa], [b, wb]) => {
    const na = wa.lastScanned ? 1 : 0, nb = wb.lastScanned ? 1 : 0;
    if (na !== nb) return na - nb;
    const va = results[a]?.value || 0, vb = results[b]?.value || 0;
    if (va !== vb) return vb - va;
    return (wa.lastScanned || 0) - (wb.lastScanned || 0);
  });
log(`queue: ${queue.length}`);

// Refresh hedges (Hyperliquid + Lighter) for already-scanned wallets with money in pools.
// Cheap compared to a full position scan, so every run keeps hedge data fresh.
{
  const hq = Object.entries(results).filter(([, r]) => r.value >= HEDGE_MIN_VALUE && Date.now() - (r.hedge?.checkedAt || 0) > RESCAN_HOURS * 3600000 && !(r.hedge?.venuesVersion >= 2));
  log(`hedge refresh: ${hq.length}`);
  let i = 0;
  const worker = async () => {
    while (i < hq.length && timeLeft() > 60 * 60000) {
      const [addr, r] = hq[i++];
      try { r.hedge = { ...(await hedgeCheck(addr, r)), venuesVersion: 2 }; } catch (e) { log("hedge failed", addr, e.message); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  await writeFile("data/results.json", JSON.stringify(results));
  log(`hedge refresh done: ${Math.min(i, hq.length)}`);
}

let done = 0;
for (const [addr, w] of queue) {
  if (timeLeft() < 10 * 60000) { log("time budget reached"); break; }
  try {
    const r = await scanWallet(addr, w.chains, poolIndex);
    if (r.value >= HEDGE_MIN_VALUE) r.hedge = { ...(await hedgeCheck(addr, r)), venuesVersion: 2 };
    results[addr] = r;
    w.lastScanned = Date.now();
    done++;
    if (done % 25 === 0) {
      log(`scanned ${done}/${queue.length}`);
      await writeFile("data/results.json", JSON.stringify(results));
      await writeFile("data/state.json", JSON.stringify(state));
    }
  } catch (e) {
    log("wallet failed", addr, e.message);
  }
}
await writeFile("data/results.json", JSON.stringify(results));
await writeFile("data/state.json", JSON.stringify(state));

// ---------- Build site data ----------
const round = (x, d = 2) => (x == null ? null : +Number(x).toFixed(d));
const wallets = Object.values(results)
  .filter((r) => r.value >= SITE_MIN_VALUE)
  .map((r) => ({
    a: r.address,
    t: r.scannedAt,
    v: Math.round(r.value),
    n7: Math.round(r.net7d),
    n30: Math.round(r.net30d),
    m30: Math.round(r.markout30d),
    c30: Math.round((r.capSec30d || 0) + (r.capSec30dClosed || 0)),
    h: r.hedge ? { s: r.hedge.hedgeShare, tok: r.hedge.tokens } : null,
    p: r.pools.map((p) => ({
      pool: p.pool, c: p.chainId, pair: p.pair, v: Math.round(p.value),
      a0: round(p.amount0, 6), a1: round(p.amount1, 6),
      w: round(p.avgWidthPct, 3), r: p.ranges.slice(0, 4).map(([lo, up]) => [round(lo * 100, 3), round(up * 100, 3)]),
      ir: p.inRange, o: p.open, n7: Math.round(p.net7d), n30: Math.round(p.net30d), c30: Math.round(p.capSec30d || 0),
    })),
  }))
  .sort((a, b) => b.n30 - a.n30);

const poolStats = {};
for (const w of wallets) for (const p of w.p) {
  const s = (poolStats[p.pool] ||= { lps: 0, value: 0, net30: 0, cs30: 0, widths: [] });
  s.lps++; s.value += p.v; s.net30 += p.n30; s.cs30 += p.c30 || 0; if (p.w != null) s.widths.push(p.w);
}
const poolsOut = pools
  .filter((p) => poolStats[p.address])
  .map((p) => {
    const s = poolStats[p.address];
    const ws = s.widths.sort((a, b) => a - b);
    return {
      pool: p.address, c: p.chainId, pair: p.pair, curator: p.curator, tier: p.tier || null, tvl: Math.round(p.tvl),
      vol7: p.volume7d != null ? Math.round(p.volume7d) : null, mkApr7: p.markoutApr7d,
      lps: s.lps, lpValue: Math.round(s.value), net30: Math.round(s.net30), c30: Math.round(s.cs30),
      medianWidth: ws.length ? ws[Math.floor(ws.length / 2)] : null,
    };
  })
  .sort((a, b) => b.net30 - a.net30);

const site = {
  generatedAt: Date.now(),
  chains: Object.fromEntries(Object.entries(CHAIN_BY_ID).map(([id, c]) => [id, c.label])),
  totals: { knownWallets: Object.keys(state.wallets).length, scanned: Object.keys(results).length, shown: wallets.length },
  wallets,
  pools: poolsOut,
};
await writeFile("site/data.json", JSON.stringify(site));

// pools each wallet ever added liquidity to (for the live wallet history on the site)
{
  const list = [], idx = {}, wp = {};
  for (const [addr, w] of Object.entries(state.wallets)) {
    if (!w.pools || !w.pools.length) continue;
    wp[addr] = w.pools.map((k) => (idx[k] ??= list.push(k) - 1));
  }
  await writeFile("site/wallet-pools.json", JSON.stringify({ generatedAt: Date.now(), pools: list, wallets: wp }));
  log(`wallet-pools: ${Object.keys(wp).length} wallets, ${list.length} pools`);
}
log(`done: scanned ${done} this run, ${wallets.length} wallets on site`);
